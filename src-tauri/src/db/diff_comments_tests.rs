use super::*;
use crate::agent::process::tests::node_row;
use crate::models::SessionStatus;

fn anchor() -> LineAnchor {
    LineAnchor {
        start_line: 2,
        end_line: 2,
        quote: vec!["b".into()],
        before: vec!["a".into()],
        after: Vec::new(),
        repeated: false,
        content_hash: "hash".into(),
    }
}

fn states(node_id: i64) -> Vec<(String, CommentState)> {
    list_diff_comments(node_id)
        .unwrap()
        .into_iter()
        .map(|comment| (comment.body, comment.state))
        .collect()
}

#[test]
fn a_comment_changes_only_in_the_state_that_allows_it() {
    let _db = crate::db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/diff-comments", SessionStatus::Ready);
    let id = insert_diff_comment(node_id, "a.ts", CommentSide::Old, &anchor(), "why?").unwrap();
    let stored = list_diff_comments(node_id).unwrap().remove(0);
    assert_eq!((stored.side, stored.anchor), (CommentSide::Old, anchor()));

    assert!(!reply_to_diff_comment(id, "too early").unwrap());
    assert!(edit_diff_comment(id, "why not?").unwrap());
    let sent = |id| move_diff_comment(id, CommentState::Draft, CommentState::Sent).unwrap();
    assert!(sent(id));
    assert!(!sent(id));
    assert!(!edit_diff_comment(id, "late").unwrap());
    assert!(!delete_diff_comment(id).unwrap());
    assert!(reply_to_diff_comment(id, "still open").unwrap());
    assert_eq!(
        states(node_id),
        [
            ("why not?".to_string(), CommentState::Sent),
            ("still open".to_string(), CommentState::Draft),
        ]
    );
    assert!(move_diff_comment(id, CommentState::Sent, CommentState::Resolved).unwrap());
    assert!(!reply_to_diff_comment(id, "too late").unwrap());
}

#[test]
fn comments_go_with_the_row_of_their_node() {
    let _db = crate::db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/diff-comments", SessionStatus::Ready);
    insert_diff_comment(node_id, "a.ts", CommentSide::New, &anchor(), "why?").unwrap();
    crate::db::delete_agent_node_enqueueing_removal(node_id, None).unwrap();
    assert_eq!(states(node_id), []);
}
