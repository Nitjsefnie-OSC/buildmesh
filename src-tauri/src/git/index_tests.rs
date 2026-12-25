// Sibling test suite for the owning module. The suite lives in its own
// file so the production module keeps only the declaration below — the
// repo's rust-test-layout gate requires it.

use super::*;
use crate::env::test_helpers::{commit_file, init_repo_with_commit, repo_is_dirty, TestDir};
use git2::Repository;
use std::fs;
use std::path::Path;

/// A repository with one committed file.
fn repo_with_commit() -> (TestDir, String) {
    let dir = TestDir::new("git_index");
    init_repo_with_commit(dir.path(), &[("f.txt", "one\n")]);
    let path = dir.path().to_string_lossy().into_owned();
    (dir, path)
}

/// Staging a new file puts it in the index.
#[test]
fn stage_path_adds_a_new_file_to_the_index() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("new.txt"), "hello\n").expect("write");

    stage_path(&path, "new.txt").expect("stage");

    let repo = Repository::open(dir.path()).expect("reopen repo");
    let index = repo.index().expect("index");
    assert!(
        index.get_path(Path::new("new.txt"), 0).is_some(),
        "the staged file must be in the index"
    );
}

/// Staging a file that is missing on disk stages the *deletion* — the index
/// must not keep an entry for a file the worktree no longer has.
#[test]
fn stage_path_stages_the_deletion_of_a_file_that_is_missing_on_disk() {
    let (dir, path) = repo_with_commit();
    fs::remove_file(dir.path().join("f.txt")).expect("remove");

    stage_path(&path, "f.txt").expect("stage deletion");

    let repo = Repository::open(dir.path()).expect("reopen repo");
    let index = repo.index().expect("index");
    assert!(
        index.get_path(Path::new("f.txt"), 0).is_none(),
        "the deletion must be staged, not left in the index"
    );
}

/// Staging a modified file updates the index entry to the worktree content.
#[test]
fn stage_path_updates_the_index_entry_for_a_modified_file() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("f.txt"), "two\n").expect("write");

    stage_path(&path, "f.txt").expect("stage");

    let repo = Repository::open(dir.path()).expect("reopen repo");
    let index = repo.index().expect("index");
    let entry = index.get_path(Path::new("f.txt"), 0).expect("index entry");
    let blob = repo.find_blob(entry.id).expect("blob");
    assert_eq!(blob.content(), b"two\n");
}

/// Reverting a tracked file puts the committed content back — the file's
/// local edit is gone and the worktree matches HEAD again.
#[test]
fn revert_path_restores_a_modified_tracked_file() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("f.txt"), "changed\n").expect("write");

    revert_path(&path, "f.txt").expect("revert");

    assert_eq!(
        fs::read_to_string(dir.path().join("f.txt")).expect("read"),
        "one\n"
    );
}

/// Reverting a file that HEAD never had removes it: there is nothing to
/// restore to.
#[test]
fn revert_path_removes_a_file_that_head_does_not_contain() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("untracked.txt"), "x\n").expect("write");

    revert_path(&path, "untracked.txt").expect("revert");

    assert!(
        !dir.path().join("untracked.txt").exists(),
        "a file HEAD never had must be removed"
    );
}

/// Reverting a newly staged file removes the file *and* its index entry — a
/// revert that left the entry behind would show the file as staged-but-
/// missing.
#[test]
fn revert_path_drops_a_staged_new_file() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("new.txt"), "x\n").expect("write");
    stage_path(&path, "new.txt").expect("stage");

    revert_path(&path, "new.txt").expect("revert");

    assert!(!dir.path().join("new.txt").exists());
    let repo = Repository::open(dir.path()).expect("reopen repo");
    let index = repo.index().expect("index");
    assert!(
        index.get_path(Path::new("new.txt"), 0).is_none(),
        "the staged entry must be dropped with the file"
    );
}

/// The structural gate: a path that resolves outside the worktree is
/// refused, even though the command layer's own traversal check is the
/// load-bearing one. This is the defence in depth behind it.
#[test]
fn stage_path_refuses_a_path_that_escapes_the_repository() {
    let dir = TestDir::new("git_index_escape");
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).expect("mkdir");
    init_repo_with_commit(&repo_dir, &[("f.txt", "one\n")]);
    fs::write(dir.path().join("outside.txt"), "x\n").expect("write");
    let path = repo_dir.to_string_lossy().into_owned();

    let error = stage_path(&path, "../outside.txt").expect_err("must refuse");

    assert!(
        error.contains("escapes repository"),
        "the error must name the escape, got {error}"
    );
}

#[test]
fn stage_path_reports_a_file_git_does_not_know() {
    let (_dir, path) = repo_with_commit();

    assert!(stage_path(&path, "missing.txt").is_err());
}

#[test]
fn stage_path_accepts_a_deletion_that_is_already_staged() {
    let (dir, path) = repo_with_commit();
    fs::remove_file(dir.path().join("f.txt")).expect("remove");

    stage_path(&path, "f.txt").expect("stage deletion");
    stage_path(&path, "f.txt").expect("stage it again");
}

#[test]
fn revert_path_leaves_other_files_that_match_the_name_as_a_pattern() {
    let dir = TestDir::new("git_index_pattern");
    init_repo_with_commit(dir.path(), &[("a[b].txt", "one\n"), ("ab.txt", "one\n")]);
    let path = dir.path().to_string_lossy().into_owned();
    fs::write(dir.path().join("a[b].txt"), "two\n").expect("write");
    fs::write(dir.path().join("ab.txt"), "two\n").expect("write");

    revert_path(&path, "a[b].txt").expect("revert");

    let content = |name: &str| fs::read_to_string(dir.path().join(name)).expect("read");
    assert_eq!(content("a[b].txt"), "one\n");
    assert_eq!(content("ab.txt"), "two\n");
}

#[cfg(unix)]
const NAMES_WITH_SPECIAL_CHARACTERS: [&str; 9] = [
    "a\\b.txt",
    "\\a.txt",
    "d\\e/f.txt",
    "a\\*.txt",
    "a\\ b.txt",
    "a[b].txt",
    "!a.txt",
    "#a.txt",
    "a.txt ",
];

#[cfg(unix)]
const LOOKALIKE_NAMES: [&str; 5] = ["ab.txt", "a.txt", "de/f.txt", "a*.txt", "a b.txt"];

#[cfg(unix)]
fn repo_with_edited_lookalikes() -> (TestDir, String) {
    let dir = TestDir::new("git_index_lookalikes");
    let files: Vec<_> = NAMES_WITH_SPECIAL_CHARACTERS
        .iter()
        .chain(&LOOKALIKE_NAMES)
        .map(|name| (*name, "one\n"))
        .collect();
    init_repo_with_commit(dir.path(), &files);
    for (name, _) in &files {
        fs::write(dir.path().join(name), "two\n").expect("edit");
    }
    let path = dir.path().to_string_lossy().into_owned();
    (dir, path)
}

#[cfg(unix)]
#[test]
fn stage_path_changes_the_index_entry_of_the_named_file_only() {
    let edited = git2::Oid::hash_object(git2::ObjectType::Blob, b"two\n").expect("hash");
    for name in NAMES_WITH_SPECIAL_CHARACTERS {
        let (dir, path) = repo_with_edited_lookalikes();
        let expected: Vec<_> = index_entries(dir.path())
            .into_iter()
            .map(|(other, id)| {
                let id = if other == name { edited } else { id };
                (other, id)
            })
            .collect();

        stage_path(&path, name).expect("stage");

        assert_eq!(
            index_entries(dir.path()),
            expected,
            "index after staging {name:?}"
        );
    }
}

#[cfg(unix)]
#[test]
fn revert_path_restores_the_named_file_only() {
    for name in NAMES_WITH_SPECIAL_CHARACTERS {
        let (dir, path) = repo_with_edited_lookalikes();
        let committed = index_entries(dir.path());
        for (other, _) in &committed {
            stage_path(&path, other).expect("stage the edit");
        }
        let staged = index_entries(dir.path());

        revert_path(&path, name).expect("revert");

        for (other, _) in &committed {
            let content = if other == name { "one\n" } else { "two\n" };
            assert_eq!(
                text(dir.path(), other).as_deref(),
                Some(content),
                "{other:?} after reverting {name:?}"
            );
        }
        let expected: Vec<_> = committed
            .into_iter()
            .zip(staged)
            .map(|(old, new)| if old.0 == name { old } else { new })
            .collect();
        assert_eq!(
            index_entries(dir.path()),
            expected,
            "index after reverting {name:?}"
        );
    }
}

#[cfg(unix)]
#[test]
fn revert_path_restores_a_file_with_a_backslash_that_a_symlink_replaced() {
    let dir = TestDir::new("git_index_backslash_link");
    init_repo_with_commit(dir.path(), &[("a\\b.txt", "one\n")]);
    let path = dir.path().to_string_lossy().into_owned();
    fs::remove_file(dir.path().join("a\\b.txt")).expect("remove");
    std::os::unix::fs::symlink("nowhere", dir.path().join("a\\b.txt")).expect("link");

    revert_path(&path, "a\\b.txt").expect("revert");

    assert_eq!(text(dir.path(), "a\\b.txt").as_deref(), Some("one\n"));
    assert!(!repo_is_dirty(dir.path()), "git status must be clean");
}

#[test]
fn revert_path_reports_a_staged_file_it_could_not_unstage() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join("loose.txt"), "x\n").expect("write");
    fs::write(dir.path().join("new.txt"), "x\n").expect("write");
    stage_path(&path, "new.txt").expect("stage");
    fs::write(dir.path().join(".git/index.lock"), "").expect("lock");

    assert!(revert_path(&path, "new.txt").is_err());
    assert!(
        dir.path().join("new.txt").exists(),
        "a failed revert must leave the file in place"
    );
    revert_path(&path, "loose.txt").expect("an untracked file needs no index write");
}

#[test]
fn revert_path_reports_a_locked_index_for_a_tracked_file() {
    let (dir, path) = repo_with_commit();
    fs::write(dir.path().join(".git/index.lock"), "").expect("lock");

    assert!(revert_path(&path, "f.txt").is_err());
}

#[cfg(unix)]
#[test]
fn stage_and_revert_act_on_a_dangling_symlink_itself() {
    use std::os::unix::fs::symlink;

    let (dir, path) = repo_with_commit();
    let indexed = |name: &str| {
        let repo = Repository::open(dir.path()).expect("reopen repo");
        let entry = repo
            .index()
            .expect("index")
            .get_path(Path::new(name), 0)
            .map(|entry| (entry.mode, entry.id));
        entry.map(|(mode, id)| {
            let target = repo.find_blob(id).expect("blob").content().to_vec();
            (mode, String::from_utf8(target).expect("utf-8"))
        })
    };
    let on_disk = |name: &str| fs::symlink_metadata(dir.path().join(name)).is_ok();

    symlink("nowhere", dir.path().join("untracked")).expect("link");
    revert_path(&path, "untracked").expect("revert");
    assert!(!on_disk("untracked"), "an untracked link must be removed");

    symlink("nowhere", dir.path().join("new")).expect("link");
    stage_path(&path, "new").expect("stage");
    assert_eq!(indexed("new"), Some((0o120000, "nowhere".to_string())));
    revert_path(&path, "new").expect("revert");
    assert!(!on_disk("new"), "a staged link must be removed");
    assert_eq!(indexed("new"), None);

    fs::remove_file(dir.path().join("f.txt")).expect("remove");
    symlink("nowhere", dir.path().join("f.txt")).expect("link");
    stage_path(&path, "f.txt").expect("stage");
    assert_eq!(indexed("f.txt"), Some((0o120000, "nowhere".to_string())));
    revert_path(&path, "f.txt").expect("revert");
    assert!(
        !fs::symlink_metadata(dir.path().join("f.txt"))
            .expect("restored file")
            .file_type()
            .is_symlink(),
        "the committed file must replace the link"
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("f.txt")).expect("read"),
        "one\n"
    );
    assert_eq!(indexed("f.txt"), Some((0o100644, "one\n".to_string())));
}

#[cfg(unix)]
#[test]
fn stage_and_revert_refuse_a_symlink_that_leaves_the_repository() {
    let (dir, path) = repo_with_commit();
    let outside = TestDir::new("git_index_outside");
    std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).expect("link");

    for result in [
        stage_path(&path, "link"),
        revert_path(&path, "link").map(drop),
    ] {
        assert!(result
            .expect_err("must refuse")
            .contains("escapes repository"));
    }
    assert!(fs::symlink_metadata(dir.path().join("link")).is_ok());
}

const TEN_LINES: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

fn repo_with_renamed_file(stage_the_old_side: bool) -> (TestDir, String) {
    let dir = TestDir::new("git_index_rename");
    init_repo_with_commit(
        dir.path(),
        &[("f.txt", "one\n"), ("src/old.txt", TEN_LINES)],
    );
    let path = dir.path().to_string_lossy().into_owned();
    fs::rename(dir.path().join("src/old.txt"), dir.path().join("new.txt")).expect("rename");
    fs::remove_dir(dir.path().join("src")).expect("remove the empty folder");
    if stage_the_old_side {
        stage_path(&path, "src/old.txt").expect("stage the old side");
    }
    stage_path(&path, "new.txt").expect("stage the new side");
    (dir, path)
}

fn text(root: &Path, name: &str) -> Option<String> {
    fs::read(root.join(name))
        .ok()
        .map(|bytes| String::from_utf8(bytes).expect("utf-8"))
}

fn index_entries(root: &Path) -> Vec<(String, git2::Oid)> {
    index_entries_by_stage(root)
        .into_iter()
        .map(|(name, _, id)| (name, id))
        .collect()
}

fn index_entries_by_stage(root: &Path) -> Vec<(String, u16, git2::Oid)> {
    let index = Repository::open(root)
        .expect("reopen repo")
        .index()
        .expect("index");
    index
        .iter()
        .map(|entry| {
            let name = String::from_utf8(entry.path).expect("utf-8");
            (name, (entry.flags >> 12) & 3, entry.id)
        })
        .collect()
}

fn stage_edit(root: &Path, name: &str) {
    fs::write(root.join(name), "edited\n").expect("edit");
    stage_path(&root.to_string_lossy(), name).expect("stage the edit");
}

fn put_in_conflict(root: &Path, name: &str) {
    let repo = Repository::open(root).expect("reopen repo");
    let mut index = repo.index().expect("index");
    let mut entry = index.get_path(Path::new(name), 0).expect("entry");
    index.remove_path(Path::new(name)).expect("remove");
    for stage in 1..=3_u16 {
        let side = format!("side {stage}\n");
        entry.id = repo.blob(side.as_bytes()).expect("blob");
        entry.flags = stage << 12;
        index.add(&entry).expect("add the conflicted side");
    }
    index.write().expect("write index");
    let markers = "<<<<<<< ours\none\n=======\ntwo\n>>>>>>> theirs\n";
    fs::write(root.join(name), markers).expect("write the conflict text");
}

fn index_names(root: &Path) -> Vec<String> {
    index_entries(root)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}

#[test]
fn stage_path_of_a_renamed_file_stages_the_removal_of_the_old_one() {
    let (dir, path) = repo_with_renamed_file(false);

    stage_path(&path, "new.txt").expect("stage");

    assert_eq!(index_names(dir.path()), ["f.txt", "new.txt"]);
    assert_eq!(text(dir.path(), "f.txt").as_deref(), Some("one\n"));
    assert_eq!(text(dir.path(), "new.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(dir.path(), "src/old.txt"), None);
}

#[test]
fn stage_path_of_an_untracked_file_leaves_a_similar_deleted_file_in_the_index() {
    let dir = TestDir::new("git_index_untracked");
    init_repo_with_commit(dir.path(), &[("old.txt", TEN_LINES)]);
    let path = dir.path().to_string_lossy().into_owned();
    fs::rename(dir.path().join("old.txt"), dir.path().join("new.txt")).expect("rename");

    stage_path(&path, "new.txt").expect("stage");

    assert_eq!(index_names(dir.path()), ["new.txt", "old.txt"]);
}

fn assert_rename_undone(root: &Path) {
    assert_eq!(text(root, "src/old.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(root, "new.txt"), None);
    assert!(!repo_is_dirty(root), "git status must be clean");
}

#[test]
fn revert_path_brings_the_old_file_back_for_a_staged_rename() {
    let (dir, path) = repo_with_renamed_file(true);

    revert_path(&path, "new.txt").expect("revert");

    assert_rename_undone(dir.path());
}

#[test]
fn revert_path_drops_later_edits_of_a_renamed_file() {
    let (dir, path) = repo_with_renamed_file(true);
    fs::write(dir.path().join("new.txt"), format!("{TEN_LINES}later\n")).expect("edit");

    revert_path(&path, "new.txt").expect("revert");

    assert_rename_undone(dir.path());
}

#[test]
fn revert_path_brings_the_old_file_back_when_only_the_new_side_is_staged() {
    let (dir, path) = repo_with_renamed_file(false);

    revert_path(&path, "new.txt").expect("revert");

    assert_rename_undone(dir.path());
}

#[test]
fn revert_path_brings_back_the_head_name_of_a_file_renamed_twice() {
    let dir = TestDir::new("git_index_renamed_twice");
    init_repo_with_commit(dir.path(), &[("base.txt", TEN_LINES)]);
    let path = dir.path().to_string_lossy().into_owned();
    let rename_and_stage = |from: &str, to: &str| {
        fs::rename(dir.path().join(from), dir.path().join(to)).expect("rename");
        stage_path(&path, from).expect("stage the old side");
        stage_path(&path, to).expect("stage the new side");
    };
    rename_and_stage("base.txt", "head.txt");
    let repo = Repository::open(dir.path()).expect("reopen repo");
    commit_file(&repo, dir.path(), "note.txt", "x\n");
    rename_and_stage("head.txt", "new.txt");

    revert_path(&path, "new.txt").expect("revert");

    assert_eq!(text(dir.path(), "head.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(dir.path(), "base.txt"), None);
    assert_eq!(text(dir.path(), "new.txt"), None);
    assert!(!repo_is_dirty(dir.path()), "git status must be clean");
}

#[test]
fn revert_path_changes_nothing_when_a_file_or_folder_is_in_the_way_of_the_old_file() {
    for in_the_way in ["src/old.txt", "src", "src/old.txt/inside.txt"] {
        let (dir, path) = repo_with_renamed_file(true);
        let place = dir.path().join(in_the_way);
        fs::create_dir_all(place.parent().expect("parent")).expect("mkdir");
        fs::write(&place, "mine\n").expect("write");
        let before = index_entries(dir.path());

        let result = revert_path(&path, "new.txt");

        assert!(result.is_err(), "{in_the_way} must stop the revert");
        assert_eq!(text(dir.path(), in_the_way).as_deref(), Some("mine\n"));
        assert_eq!(text(dir.path(), "new.txt").as_deref(), Some(TEN_LINES));
        assert_eq!(index_entries(dir.path()), before);
    }
}

#[cfg(unix)]
#[test]
fn revert_path_keeps_a_symlink_that_stands_for_the_folder_of_the_old_file() {
    let (dir, path) = repo_with_renamed_file(true);
    fs::create_dir(dir.path().join("other")).expect("mkdir");
    std::os::unix::fs::symlink("other", dir.path().join("src")).expect("link");

    let result = revert_path(&path, "new.txt");

    assert!(result.is_err(), "the link must stop the revert");
    assert!(fs::symlink_metadata(dir.path().join("src"))
        .expect("the link")
        .file_type()
        .is_symlink());
    assert_eq!(text(dir.path(), "new.txt").as_deref(), Some(TEN_LINES));
}

#[cfg(unix)]
#[test]
fn revert_path_brings_back_an_old_file_whose_name_holds_a_backslash() {
    let dir = TestDir::new("git_index_backslash");
    init_repo_with_commit(dir.path(), &[("a\\b.txt", TEN_LINES)]);
    let path = dir.path().to_string_lossy().into_owned();
    fs::rename(dir.path().join("a\\b.txt"), dir.path().join("new.txt")).expect("rename");
    stage_path(&path, "a\\b.txt").expect("stage the old side");
    stage_path(&path, "new.txt").expect("stage the new side");

    revert_path(&path, "new.txt").expect("revert");

    assert_eq!(text(dir.path(), "a\\b.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(dir.path(), "new.txt"), None);
    assert!(!repo_is_dirty(dir.path()), "git status must be clean");
}

#[test]
fn revert_path_of_a_rename_can_be_repeated_after_the_index_was_locked() {
    let (dir, path) = repo_with_renamed_file(true);
    let lock = dir.path().join(".git/index.lock");
    fs::write(&lock, "").expect("lock");

    assert!(revert_path(&path, "new.txt").is_err());
    assert_eq!(text(dir.path(), "src/old.txt"), None);
    assert_eq!(text(dir.path(), "new.txt").as_deref(), Some(TEN_LINES));

    fs::remove_file(&lock).expect("unlock");
    revert_path(&path, "new.txt").expect("revert");
    assert_rename_undone(dir.path());
}

#[test]
fn revert_path_of_a_rename_works_while_another_file_is_in_conflict() {
    let (dir, path) = repo_with_renamed_file(true);
    put_in_conflict(dir.path(), "f.txt");

    revert_path(&path, "new.txt").expect("revert");

    assert_eq!(text(dir.path(), "src/old.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(dir.path(), "new.txt"), None);
    let index = Repository::open(dir.path())
        .expect("reopen repo")
        .index()
        .expect("index");
    assert!(index.has_conflicts(), "the other file stays in conflict");
}

#[test]
fn revert_path_of_a_rename_keeps_other_conflicts_when_the_old_name_starts_with_a_hash() {
    let dir = TestDir::new("git_index_rename_hash");
    init_repo_with_commit(dir.path(), &[("#old.txt", TEN_LINES), ("c.txt", "one\n")]);
    let path = dir.path().to_string_lossy().into_owned();
    put_in_conflict(dir.path(), "c.txt");
    let expected = index_entries_by_stage(dir.path());
    fs::rename(dir.path().join("#old.txt"), dir.path().join("new.txt")).expect("rename");
    stage_path(&path, "#old.txt").expect("stage the old side");
    stage_path(&path, "new.txt").expect("stage the new side");

    revert_path(&path, "new.txt").expect("revert");

    assert_eq!(text(dir.path(), "#old.txt").as_deref(), Some(TEN_LINES));
    assert_eq!(text(dir.path(), "new.txt"), None);
    assert_eq!(
        index_entries_by_stage(dir.path()),
        expected,
        "index after reverting the rename of \"#old.txt\""
    );
}

#[cfg(target_os = "linux")]
#[test]
fn revert_path_brings_back_an_old_file_whose_name_is_not_utf8() {
    use std::os::unix::ffi::OsStrExt;

    let dir = TestDir::new("git_index_not_utf8");
    let repo = init_repo_with_commit(dir.path(), &[("f.txt", "one\n")]);
    let path = dir.path().to_string_lossy().into_owned();
    let old = Path::new(std::ffi::OsStr::from_bytes(b"old\xff.txt"));
    fs::write(dir.path().join(old), TEN_LINES).expect("write");
    let mut index = repo.index().expect("index");
    index.add_path(old).expect("stage");
    index.write().expect("write index");
    commit_file(&repo, dir.path(), "note.txt", "x\n");
    fs::rename(dir.path().join(old), dir.path().join("new.txt")).expect("rename");
    index.remove_path(old).expect("stage the old side");
    index.write().expect("write index");
    stage_path(&path, "new.txt").expect("stage the new side");

    revert_path(&path, "new.txt").expect("revert");

    let restored = fs::read(dir.path().join(old)).expect("read the old file");
    assert_eq!(restored, TEN_LINES.as_bytes(), "content of {old:?}");
    assert_eq!(text(dir.path(), "new.txt"), None);
    let index = Repository::open(dir.path())
        .expect("reopen repo")
        .index()
        .expect("index");
    assert!(index.get_path(old, 0).is_some(), "{old:?} in the index");
    assert!(!repo_is_dirty(dir.path()), "git status must be clean");
}

fn assert_revert_resets_only(name: &str, in_conflict: &[&str], change: fn(&Path, &str)) {
    let dir = TestDir::new("git_index_conflicts");
    let files: Vec<_> = in_conflict
        .iter()
        .chain([&name])
        .map(|file| (*file, "one\n"))
        .collect();
    init_repo_with_commit(dir.path(), &files);
    for other in in_conflict {
        put_in_conflict(dir.path(), other);
    }
    let expected = index_entries_by_stage(dir.path());
    change(dir.path(), name);

    let result = revert_path(&dir.path().to_string_lossy(), name);

    assert_eq!(result, Ok(None), "result of reverting {name:?}");
    assert_eq!(
        text(dir.path(), name).as_deref(),
        Some("one\n"),
        "content of {name:?}"
    );
    assert_eq!(
        index_entries_by_stage(dir.path()),
        expected,
        "index after reverting {name:?}"
    );
    let repo = Repository::open(dir.path()).expect("reopen repo");
    let statuses = repo.statuses(None).expect("status");
    assert!(
        statuses
            .iter()
            .all(|entry| entry.path_bytes() != name.as_bytes()),
        "git status must be clean for {name:?}"
    );
}

#[test]
fn revert_path_keeps_the_conflicts_of_other_files() {
    for name in ["#a.txt", "#dir/a.txt", "!", "a"] {
        assert_revert_resets_only(name, &["a.txt", "dir/a.txt", "c.txt"], stage_edit);
    }
}

#[cfg(unix)]
#[test]
fn revert_path_keeps_the_conflicts_of_files_with_a_similar_name() {
    for name in [
        "a.txt ", "a.txt\t", " ", "*", "a\\", "a\\ b", "a\nb", "a.txt\r",
    ] {
        assert_revert_resets_only(name, &["a.txt", "a", "a b"], stage_edit);
    }
}

#[test]
fn revert_path_ends_the_conflict_of_the_named_file() {
    assert_revert_resets_only("c.txt", &["a.txt"], put_in_conflict);
}

#[cfg(unix)]
#[test]
fn revert_path_ends_the_conflict_of_the_named_file_and_not_of_a_similar_name() {
    assert_revert_resets_only("a.txt ", &["a.txt"], put_in_conflict);
}

#[test]
fn revert_path_ends_a_conflict_whose_file_already_has_the_committed_content() {
    assert_revert_resets_only("c.txt", &["a.txt"], |root, name| {
        put_in_conflict(root, name);
        fs::write(root.join(name), "one\n").expect("write");
    });
}

#[test]
fn revert_path_drops_a_staged_edit_whose_file_already_has_the_committed_content() {
    assert_revert_resets_only("c.txt", &["a.txt"], |root, name| {
        stage_edit(root, name);
        fs::write(root.join(name), "one\n").expect("write");
    });
}

#[test]
fn revert_path_brings_back_a_folder_that_a_file_replaced() {
    for in_conflict in [false, true] {
        let dir = TestDir::new("git_index_folder");
        init_repo_with_commit(dir.path(), &[("x/a.txt", "one\n"), ("x/b.txt", "two\n")]);
        let expected = index_entries_by_stage(dir.path());
        if in_conflict {
            put_in_conflict(dir.path(), "x/a.txt");
        }
        fs::remove_dir_all(dir.path().join("x")).expect("remove the folder");
        stage_edit(dir.path(), "x");
        if in_conflict {
            let repo = Repository::open(dir.path()).expect("reopen repo");
            let mut index = repo.index().expect("index");
            let mut theirs = index.get_path(Path::new("x"), 0).expect("entry");
            index.remove_path(Path::new("x")).expect("remove");
            theirs.flags = 3 << 12;
            index.add(&theirs).expect("add the conflicted side");
            index.write().expect("write index");
        }

        revert_path(&dir.path().to_string_lossy(), "x").expect("revert");

        assert_eq!(text(dir.path(), "x/a.txt").as_deref(), Some("one\n"));
        assert_eq!(text(dir.path(), "x/b.txt").as_deref(), Some("two\n"));
        assert_eq!(
            index_entries_by_stage(dir.path()),
            expected,
            "index after reverting \"x\", in conflict: {in_conflict}"
        );
        assert!(!repo_is_dirty(dir.path()), "git status must be clean");
    }
}

#[test]
fn revert_path_brings_back_a_file_that_a_folder_replaced() {
    assert_revert_resets_only("x", &["c.txt"], |root, name| {
        fs::remove_file(root.join(name)).expect("remove the file");
        fs::create_dir(root.join(name)).expect("create the folder");
        stage_edit(root, "x/n.txt");
    });
}

#[test]
fn revert_path_of_a_new_file_brings_no_deleted_file_back() {
    let (dir, path) = repo_with_commit();
    fs::remove_file(dir.path().join("f.txt")).expect("remove");
    fs::write(dir.path().join("new.txt"), "unrelated\n").expect("write");
    stage_path(&path, "new.txt").expect("stage");

    revert_path(&path, "new.txt").expect("revert");

    assert_eq!(text(dir.path(), "new.txt"), None);
    assert_eq!(text(dir.path(), "f.txt"), None);
}

#[test]
fn revert_path_names_the_file_it_brought_back() {
    let (dir, path) = repo_with_renamed_file(true);
    fs::write(dir.path().join("f.txt"), "two\n").expect("write");
    fs::write(dir.path().join("loose.txt"), "x\n").expect("write");

    assert_eq!(revert_path(&path, "loose.txt"), Ok(None));
    assert_eq!(
        revert_path(&path, "new.txt"),
        Ok(Some("src/old.txt".to_string()))
    );
    assert_eq!(revert_path(&path, "f.txt"), Ok(None));
}

const IS_A_REPOSITORY: &str = "it is a Git repository of its own, such as a submodule. \
                               Nothing was changed. Use Git in a terminal instead.";
const IS_A_FOLDER: &str = "it is a folder, not a file";

fn put_repository(root: &Path, name: &str) {
    init_repo_with_commit(&root.join(name), &[("code.txt", "one\n")]);
}

fn put_submodule(root: &Path, name: &str) {
    put_repository(root, name);
    let git_dir = root.join(".git/modules").join(name);
    fs::create_dir_all(git_dir.parent().expect("parent")).expect("mkdir");
    fs::rename(root.join(name).join(".git"), git_dir).expect("move the git folder");
    fs::write(
        root.join(name).join(".git"),
        format!("gitdir: ../.git/modules/{name}\n"),
    )
    .expect("write the .git file");
    stage_path(&root.to_string_lossy(), name).expect("stage the submodule");
}

fn repo_with_submodule() -> (TestDir, String) {
    let (dir, path) = repo_with_commit();
    put_submodule(dir.path(), "vendor");
    let repo = Repository::open(dir.path()).expect("reopen repo");
    commit_file(&repo, dir.path(), "g.txt", "one\n");
    (dir, path)
}

fn move_submodule(root: &Path) {
    let inside = root.join("vendor");
    let repo = Repository::open(&inside).expect("open the submodule");
    commit_file(&repo, &inside, "code.txt", "two\n");
}

fn assert_revert_refuses(name: &str, reason: &str, change: fn(&Path)) {
    let (dir, path) = repo_with_submodule();
    change(dir.path());
    let inside = dir.path().join(name);
    fs::write(inside.join("code.txt"), "edited\n").expect("edit");
    fs::write(inside.join("loose.txt"), "mine\n").expect("write");
    let head_inside = || -> Option<git2::Oid> {
        let repo = Repository::open(&inside).ok()?;
        let head = repo.head().ok()?;
        head.target()
    };
    let index_before = index_entries(dir.path());
    let head_before = head_inside();

    let result = revert_path(&path, name);

    assert!(result.is_err(), "reverting {name:?} must stop");
    assert_eq!(index_entries(dir.path()), index_before);
    assert_eq!(head_inside(), head_before);
    assert_eq!(text(&inside, "code.txt").as_deref(), Some("edited\n"));
    assert_eq!(text(&inside, "loose.txt").as_deref(), Some("mine\n"));
    assert_eq!(result, Err(format!("cannot revert {name}: {reason}")));
}

#[test]
fn revert_path_refuses_a_submodule_on_another_commit() {
    assert_revert_refuses("vendor", IS_A_REPOSITORY, move_submodule);
}

#[test]
fn revert_path_refuses_a_submodule_whose_other_commit_is_staged() {
    assert_revert_refuses("vendor", IS_A_REPOSITORY, |root| {
        move_submodule(root);
        stage_path(&root.to_string_lossy(), "vendor").expect("stage the move");
    });
}

#[test]
fn revert_path_refuses_a_submodule_with_edits_only() {
    assert_revert_refuses("vendor", IS_A_REPOSITORY, |_| {});
}

#[test]
fn revert_path_refuses_an_added_submodule() {
    assert_revert_refuses("added", IS_A_REPOSITORY, |root| {
        put_submodule(root, "added");
    });
}

#[test]
fn revert_path_refuses_an_untracked_repository() {
    assert_revert_refuses("nested/", IS_A_REPOSITORY, |root| {
        put_repository(root, "nested");
    });
}

#[test]
fn revert_path_refuses_a_repository_that_took_the_place_of_a_file() {
    assert_revert_refuses("f.txt", IS_A_REPOSITORY, |root| {
        fs::remove_file(root.join("f.txt")).expect("remove the file");
        put_repository(root, "f.txt");
    });
}

#[test]
fn revert_path_refuses_an_added_submodule_that_is_a_plain_folder_now() {
    assert_revert_refuses("added", IS_A_FOLDER, |root| {
        put_submodule(root, "added");
        fs::remove_file(root.join("added/.git")).expect("remove the .git file");
    });
}

#[test]
fn revert_path_refuses_an_added_submodule_whose_folder_is_empty() {
    let (dir, path) = repo_with_commit();
    put_submodule(dir.path(), "added");
    fs::remove_dir_all(dir.path().join("added")).expect("remove the folder");
    fs::create_dir(dir.path().join("added")).expect("create the folder");
    let before = index_entries(dir.path());

    let result = revert_path(&path, "added");

    assert_eq!(index_entries(dir.path()), before);
    assert_eq!(result, Err(format!("cannot revert added: {IS_A_FOLDER}")));
}

#[test]
fn revert_path_refuses_a_plain_folder_that_took_the_place_of_a_submodule() {
    assert_revert_refuses("vendor", IS_A_FOLDER, |root| {
        fs::remove_file(root.join("vendor/.git")).expect("remove the .git file");
        let repo = Repository::open(root).expect("reopen repo");
        let mut index = repo.index().expect("index");
        index.remove_path(Path::new("vendor")).expect("remove");
        index.write().expect("write index");
    });
}

#[test]
fn revert_path_unstages_the_other_commit_of_a_submodule_that_is_not_checked_out() {
    for keep_an_empty_folder in [false, true] {
        let (dir, path) = repo_with_submodule();
        let committed = index_entries(dir.path());
        move_submodule(dir.path());
        stage_path(&path, "vendor").expect("stage the move");
        assert_ne!(index_entries(dir.path()), committed);
        fs::remove_dir_all(dir.path().join("vendor")).expect("remove the folder");
        if keep_an_empty_folder {
            fs::create_dir(dir.path().join("vendor")).expect("create the folder");
        }

        assert_eq!(revert_path(&path, "vendor"), Ok(None));

        assert_eq!(
            index_entries(dir.path()),
            committed,
            "index, empty folder: {keep_an_empty_folder}"
        );
    }
}

#[cfg(unix)]
#[test]
fn revert_path_removes_a_link_to_a_submodule_and_not_the_submodule() {
    let (dir, path) = repo_with_submodule();
    std::os::unix::fs::symlink("vendor", dir.path().join("link")).expect("link");

    assert_eq!(revert_path(&path, "link"), Ok(None));

    assert!(fs::symlink_metadata(dir.path().join("link")).is_err());
    assert_eq!(
        text(dir.path(), "vendor/code.txt").as_deref(),
        Some("one\n")
    );
}
