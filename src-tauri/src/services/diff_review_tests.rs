use std::fs;
use std::sync::mpsc::Receiver;

use super::*;
use crate::agent::process::tests::{capture_writes, node_row, wait_on};
use crate::agent::session_lifecycle::testing::RecordingSink;
use crate::db::test_support::{isolated, IsolatedDbGuard};
use crate::env::test_helpers::TestDir;
use crate::models::CommentSide;

const PATH: &str = "src/a.ts";
const BASE: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const NOW: &str = "one\ntwo\nthree\nFOUR\nfive\nsix\nseven\n";

struct Review {
    node_id: i64,
    registry: AgentProcessRegistry,
    writes: Receiver<Vec<u8>>,
    dir: TestDir,
    _db: IsolatedDbGuard,
}

impl Drop for Review {
    fn drop(&mut self) {
        self.registry.kill_session(self.node_id);
    }
}

impl Review {
    fn new(provider: &str) -> Self {
        let db = isolated();
        let dir = TestDir::new("diff_review");
        let repo = git2::Repository::init(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(dir.path().join(PATH), BASE).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new(PATH)).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("t", "t@example.com").unwrap();
        let first = repo
            .commit(Some("HEAD"), &sig, &sig, "base", &tree, &[])
            .unwrap();
        repo.reference("refs/remotes/origin/main", first, true, "base")
            .unwrap();
        let node_id = node_row(provider, dir.path().to_str().unwrap(), SessionStatus::Ready);
        let registry = AgentProcessRegistry::new();
        let writes = capture_writes(&registry, node_id, 8);
        let review = Self {
            node_id,
            registry,
            writes,
            dir,
            _db: db,
        };
        review.write(NOW);
        review
    }

    fn write(&self, content: &str) {
        fs::write(self.dir.path().join(PATH), content).unwrap();
    }

    fn comment(&self, side: CommentSide, line: usize, body: &str) -> Result<(), String> {
        let ids = crate::diff::content_ids(Some(self.node_id), "", &[PATH.to_string()]).unwrap();
        add(
            self.node_id,
            &NewDiffComment {
                path: PATH.into(),
                content_id: ids[PATH].clone(),
                side,
                start_line: line,
                end_line: line,
                body: body.into(),
            },
        )
    }

    fn shown(&self) -> Vec<(String, CommentState)> {
        list(self.node_id)
            .unwrap()
            .into_iter()
            .map(|comment| (comment.location, comment.state))
            .collect()
    }

    fn drafts(&self) -> Result<Vec<DiffComment>, String> {
        let ids: Vec<i64> = list(self.node_id).unwrap().iter().map(|c| c.id).collect();
        drafts_to_send(self.node_id, &ids)
    }

    fn send_these(&self, drafts: &[DiffComment]) -> Result<InputOutcome, String> {
        let sink = RecordingSink::new();
        send(&self.registry, &sink, self.node_id, "", drafts)
    }

    fn send(&self) -> Result<InputOutcome, String> {
        self.send_these(&self.drafts()?)
    }

    fn written(&self) -> String {
        let bytes: Vec<u8> = self.writes.try_iter().flatten().collect();
        String::from_utf8(bytes).unwrap()
    }
}

#[test]
fn both_sides_reach_the_agent_as_one_prompt_and_then_report_what_changed() {
    let review = Review::new("claude");
    review.comment(CommentSide::New, 4, "Lower case.").unwrap();
    review.comment(CommentSide::Old, 4, "Keep this.").unwrap();
    review.write(&format!("zero\n{NOW}"));
    assert!(review.send().unwrap().activity.submitted);
    let written = review.written();
    assert!(
        written.contains("Review of your changes: 2 comments."),
        "{written}"
    );
    assert!(
        written.contains("src/a.ts, line 5 (new version)\n   > FOUR\n   Lower case."),
        "{written}"
    );
    assert!(
        written.contains("src/a.ts, line 4 (removed line)\n   > four\n   Keep this."),
        "{written}"
    );

    review.write(BASE);
    assert_eq!(
        review.shown(),
        ["new", "old"].map(|version| (
            format!("line 4 ({version} version, changed since this comment)"),
            CommentState::Sent
        ))
    );
}

#[test]
fn a_refused_or_unsubmitted_review_keeps_its_drafts_and_says_why() {
    let review = Review::new("claude");
    review.comment(CommentSide::New, 4, "Lower case.").unwrap();
    let draft = [("line 4 (new version)".to_string(), CommentState::Draft)];
    db::update_agent_node_status(review.node_id, SessionStatus::Running).unwrap();
    assert!(review
        .send()
        .unwrap_err()
        .contains("in the middle of a turn"));
    wait_on(review.node_id, LifecycleKind::QuestionRequested);
    assert!(review.send().unwrap_err().contains("its question"));
    wait_on(review.node_id, LifecycleKind::PermissionRequested);
    assert!(review.send().unwrap_err().contains("permission request"));
    db::update_agent_node_status(review.node_id, SessionStatus::Ready).unwrap();
    review
        .registry
        .write_input(review.node_id, b"draft")
        .unwrap();
    assert!(review.send().unwrap_err().contains("unsent text"));
    assert_eq!(review.written(), "draft");
    assert_eq!(review.shown(), draft);
}

#[test]
fn a_draft_edited_while_the_review_goes_out_stays_a_draft() {
    let review = Review::new("claude");
    review.comment(CommentSide::New, 4, "Lower case.").unwrap();
    review.comment(CommentSide::Old, 4, "Keep this.").unwrap();
    let drafts = review.drafts().unwrap();
    let edited = drafts.iter().find(|c| c.body == "Keep this.").unwrap().id;
    edit(edited, "Delete this.").unwrap();
    assert!(review.send_these(&drafts).unwrap().activity.submitted);
    assert!(review.written().contains("Keep this."));
    let mut left: Vec<_> = list(review.node_id)
        .unwrap()
        .into_iter()
        .map(|comment| (comment.body, comment.state))
        .collect();
    left.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        left,
        [
            ("Delete this.".to_string(), CommentState::Draft),
            ("Lower case.".to_string(), CommentState::Sent),
        ]
    );
}

#[test]
fn a_file_too_large_to_compare_is_unknown_and_not_changed() {
    let review = Review::new("claude");
    review.comment(CommentSide::Old, 4, "Keep this.").unwrap();
    for too_large in [
        "x\n".repeat(crate::diff::engine::MAX_DIFF_COMBINED_LINES),
        "x".repeat(crate::diff::engine::MAX_DIFF_COMBINED_BYTES),
    ] {
        review.write(&too_large);
        let shown = list(review.node_id).unwrap();
        assert_eq!(shown[0].placement, CommentPlacement::Unknown);
        assert_eq!(shown[0].location, "line 4 (old version)");
        let refused = review.send().unwrap_err();
        assert!(refused.contains("nothing was sent"), "{refused}");
    }
    assert_eq!(review.written(), "");
    review.write(BASE);
    let shown = list(review.node_id).unwrap();
    assert_eq!(shown[0].placement, CommentPlacement::Outdated);
}

#[test]
fn a_node_without_an_agent_that_takes_prompts_gets_no_review() {
    for provider in ["terminal", "freebuff"] {
        let review = Review::new(provider);
        review.comment(CommentSide::New, 4, "Lower case.").unwrap();
        assert!(review.send().is_err(), "{provider}");
        assert_eq!(review.written(), "", "{provider}");
    }
}

#[test]
fn a_comment_is_saved_only_on_lines_that_are_still_shown() {
    let review = Review::new("claude");
    for (side, line, body) in [
        (CommentSide::New, 4, "  "),
        (CommentSide::New, 9, "past the end"),
        (CommentSide::Old, 5, "not removed"),
    ] {
        assert!(review.comment(side, line, body).is_err(), "{body}");
    }
    let stale = NewDiffComment {
        path: PATH.into(),
        content_id: "stale".into(),
        side: CommentSide::New,
        start_line: 4,
        end_line: 4,
        body: "Lower case.".into(),
    };
    let refused = add(review.node_id, &stale).unwrap_err();
    assert!(refused.contains("not saved"), "{refused}");
    assert!(review.shown().is_empty());
}
