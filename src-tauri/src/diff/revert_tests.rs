use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use git2::Repository;

use super::*;
use crate::diff::engine::{
    content_ids, diff_against_base_with_options, MAX_DIFF_COMBINED_BYTES, MAX_DIFF_COMBINED_LINES,
};
use crate::env::test_helpers::TestDir;
use crate::models::{FileDiff, StoredContent};

struct Fixture {
    repo: Repository,
    dir: TestDir,
}

fn commit(repo: &Repository) {
    let sig = git2::Signature::now("t", "t@example.com").unwrap();
    let mut index = repo.index().unwrap();
    index
        .add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)
        .unwrap();
    index.update_all(["*"].iter(), None).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let parent = repo.head().ok().map(|head| head.peel_to_commit().unwrap());
    let parents: Vec<_> = parent.iter().collect();
    repo.commit(Some("HEAD"), &sig, &sig, "work", &tree, &parents)
        .unwrap();
}

impl Fixture {
    fn new(files: &[(&str, &[u8])]) -> Self {
        let dir = TestDir::new("diff_revert");
        let repo = Repository::init(dir.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.autocrlf", false)
            .unwrap();
        for (path, bytes) in files {
            let full = dir.path().join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, bytes).unwrap();
        }
        commit(&repo);
        repo.branch(
            "base",
            &repo.head().unwrap().peel_to_commit().unwrap(),
            true,
        )
        .unwrap();
        Self { repo, dir }
    }

    fn path(&self) -> &str {
        self.dir.path().to_str().unwrap()
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        fs::write(self.dir.path().join(path), bytes).unwrap();
    }

    fn read(&self, path: &str) -> Vec<u8> {
        fs::read(self.dir.path().join(path)).unwrap()
    }

    fn shown(&self, path: &str) -> FileDiff {
        diff_against_base_with_options(self.path(), "base", Some(path), None, true)
            .unwrap()
            .files
            .remove(0)
    }

    fn content_id(&self, path: &str) -> String {
        content_ids(self.path(), &base(), &[path.to_string()], None)
            .unwrap()
            .remove(path)
            .unwrap()
    }

    fn revert(&self, path: &str, hunk: Option<HunkRange>) -> Result<NodeRevert, String> {
        revert_change(self.path(), base(), path, &self.content_id(path), hunk)
    }

    fn undo(&self, revert: &NodeRevert) -> Result<(), String> {
        RevertTarget::open(self.path(), base())
            .unwrap()
            .undo(&revert.files)
    }

    fn history(&self) -> (git2::Oid, Vec<u8>) {
        let head = self.repo.head().unwrap().target().unwrap();
        (head, fs::read(self.repo.path().join("index")).unwrap())
    }

    fn files(&self) -> BTreeMap<String, (Option<u32>, Vec<u8>)> {
        let target = RevertTarget::open(self.path(), base()).unwrap();
        walk(self.dir.path())
            .into_iter()
            .map(|path| {
                let content = target.content(&path).unwrap().unwrap();
                let kind = if content.symlink {
                    None
                } else {
                    Some(content.permissions.unwrap_or_default())
                };
                (path, (kind, content.bytes))
            })
            .collect()
    }
}

fn walk(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap().map(Result::unwrap) {
            if entry.file_name() == ".git" {
                continue;
            }
            if entry.file_type().unwrap().is_dir() {
                folders.push(entry.path());
                continue;
            }
            let path = entry.path().strip_prefix(root).unwrap().to_path_buf();
            found.push(path.to_str().unwrap().replace('\\', "/"));
        }
    }
    found
}

fn base() -> Baseline {
    Baseline::BaseRef("base".to_string())
}

fn hunk_of(file: &FileDiff, index: usize) -> HunkRange {
    HunkRange::of(&file.hunks[index].lines)
}

fn sixty_lines(edits: [bool; 3], eol: &str) -> Vec<u8> {
    let mut lines: Vec<Vec<u8>> = Vec::new();
    for number in 1..=60 {
        match number {
            5 if edits[0] => lines.push(b"changed five".to_vec()),
            20 | 33 => lines.push(b"not \xff UTF-8".to_vec()),
            58..=60 if edits[2] => continue,
            _ => lines.push(format!("line {number}").into_bytes()),
        }
        if number == 30 && edits[1] {
            lines.extend([b"added a".to_vec(), b"added b".to_vec()]);
        }
    }
    let mut text = lines.join(eol.as_bytes());
    if edits[2] {
        text.extend_from_slice(eol.as_bytes());
    }
    text
}

#[test]
fn reverting_one_of_three_hunks_keeps_every_other_byte_and_can_be_undone() {
    for eol in ["\n", "\r\n"] {
        for committed in [false, true] {
            let edited = sixty_lines([true; 3], eol);
            let fixture = Fixture::new(&[("f.txt", &sixty_lines([false; 3], eol))]);
            fixture.write("f.txt", &edited);
            if committed {
                commit(&fixture.repo);
            }
            let history = fixture.history();
            let shown = fixture.shown("f.txt");
            assert_eq!(shown.hunks.len(), 3);
            for index in 0..3 {
                let what = format!("hunk {index}, {eol:?}, committed: {committed}");
                let revert = fixture
                    .revert("f.txt", Some(hunk_of(&shown, index)))
                    .expect(&what);
                let mut left = [true; 3];
                left[index] = false;
                assert_eq!(fixture.read("f.txt"), sixty_lines(left, eol), "{what}");
                assert_eq!(revert.was_committed, committed, "{what}");
                assert_eq!(fixture.shown("f.txt").hunks.len(), 2, "{what}");
                fixture.undo(&revert).expect(&what);
                assert_eq!(fixture.read("f.txt"), edited, "{what}: undone");
            }
            assert_eq!(fixture.history(), history, "HEAD and the index stay");
        }
    }
}

#[test]
fn hunks_at_the_ends_of_a_file_revert_to_the_merge_base() {
    let cases: [(&[u8], &[u8]); 8] = [
        (b"a\nb", b"a\nb\n"),
        (b"a\nb\n", b"a\nb"),
        (b"a\nb", b"a\nb\nc\n"),
        (b"a\nb\nc", b"a"),
        (b"a\n", b""),
        (b"", b"a\n"),
        (b"a\r\nb\r\n", b"a\nb\n"),
        (b"\n\n", b"\n"),
    ];
    for (before, after) in cases {
        let fixture = Fixture::new(&[("f.txt", before)]);
        fixture.write("f.txt", after);
        let shown = fixture.shown("f.txt");
        assert_eq!(shown.hunks.len(), 1, "{before:?} -> {after:?}");
        let revert = fixture.revert("f.txt", Some(hunk_of(&shown, 0))).unwrap();
        assert_eq!(fixture.read("f.txt"), before, "{before:?} -> {after:?}");
        fixture.undo(&revert).unwrap();
        assert_eq!(fixture.read("f.txt"), after, "{before:?} -> {after:?}");
    }
}

#[test]
fn a_context_line_keeps_its_bytes_where_the_diff_cannot_show_a_change() {
    let fixture = Fixture::new(&[("f.txt", b"not \xfe UTF-8\n2\n")]);
    fixture.write("f.txt", b"not \xff UTF-8\ntwo\n");
    let hunk = hunk_of(&fixture.shown("f.txt"), 0);
    fixture.revert("f.txt", Some(hunk)).unwrap();
    assert_eq!(fixture.read("f.txt"), b"not \xff UTF-8\n2\n");
}

type Change = fn(&Fixture);

#[test]
fn reverting_a_whole_file_can_be_undone_and_leaves_head_and_the_index() {
    let base_files: [(&str, &[u8]); 3] = [
        ("dir/f.txt", b"1\n2\n3\n4\n5\n6\n7\n8\n"),
        ("picture.png", b"\x89PNG\0one"),
        ("other.txt", b"other\n"),
    ];
    let cases: [(&str, &str, Change); 5] = [
        ("an edit", "dir/f.txt", |f| f.write("dir/f.txt", "1\r\ntwo")),
        ("a binary file", "picture.png", |f| {
            f.write("picture.png", b"\x89PNG\0two")
        }),
        ("a new file", "new.txt", |f| f.write("new.txt", "new\n")),
        ("a deleted file", "dir/f.txt", |f| {
            fs::remove_dir_all(f.dir.path().join("dir")).unwrap()
        }),
        ("a large file", "other.txt", |f| {
            f.write("other.txt", "x\n".repeat(2 * 1024 * 1024))
        }),
    ];
    for (what, path, change) in cases {
        for committed in [false, true] {
            let fixture = Fixture::new(&base_files);
            let base_state = fixture.files();
            change(&fixture);
            if committed {
                commit(&fixture.repo);
            }
            let (changed_state, history) = (fixture.files(), fixture.history());
            let revert = fixture.revert(path, None).expect(what);
            assert_eq!(fixture.files(), base_state, "{what}: reverted");
            assert_eq!(revert.was_committed, committed, "{what}");
            fixture.undo(&revert).expect(what);
            assert_eq!(fixture.files(), changed_state, "{what}: undone");
            assert_eq!(fixture.history(), history, "{what}");
        }
    }
}

#[test]
fn reverting_a_renamed_file_brings_the_old_one_back() {
    let fixture = Fixture::new(&[("old.txt", b"1\n2\n3\n4\n5\n6\n7\n8\n")]);
    let base_state = fixture.files();
    fs::rename(
        fixture.dir.path().join("old.txt"),
        fixture.dir.path().join("new.txt"),
    )
    .unwrap();
    fixture.write("new.txt", "1\n2\n3\n4\n5\n6\n7\neight\n");
    commit(&fixture.repo);
    let renamed_state = fixture.files();

    let revert = fixture.revert("new.txt", None).unwrap();
    assert_eq!(fixture.files(), base_state);
    fixture.undo(&revert).unwrap();
    assert_eq!(fixture.files(), renamed_state);

    fs::create_dir(fixture.dir.path().join("old.txt")).unwrap();
    fixture.write("old.txt/mine.txt", "mine\n");
    let state = fixture.files();
    let error = fixture.revert("new.txt", None).unwrap_err();
    assert!(error.contains("in the way"), "{error}");
    assert_eq!(fixture.files(), state);
}

#[test]
fn a_file_and_a_folder_that_changed_places_come_back_and_can_be_undone() {
    let cases = [
        ("place", "place/new.txt"),
        ("place", "place/a/b/new.txt"),
        ("place/old.txt", "place"),
        ("place/a/b/old.txt", "place"),
    ];
    for (old, new) in cases {
        let what = format!("{old} -> {new}");
        let fixture = Fixture::new(&[(old, b"1\n2\n3\n4\n5\n6\n7\n8\n")]);
        let base_state = fixture.files();
        let at = |path: &str| fixture.dir.path().join(path);
        fs::rename(at(old), at("moved")).unwrap();
        if at("place").is_dir() {
            fs::remove_dir_all(at("place")).unwrap();
        }
        fs::create_dir_all(at(new).parent().unwrap()).unwrap();
        fs::rename(at("moved"), at(new)).unwrap();
        commit(&fixture.repo);
        let renamed_state = fixture.files();
        let revert_shown = || {
            let shown = fixture.shown(new).content_id.unwrap();
            revert_change(fixture.path(), base(), new, &shown, None)
        };

        let revert = revert_shown().expect(&what);
        assert_eq!(fixture.files(), base_state, "{what}: reverted");
        fixture.undo(&revert).expect(&what);
        assert_eq!(fixture.files(), renamed_state, "{what}: undone");

        if new.starts_with("place/") {
            fixture.write("place/mine.txt", "mine\n");
            let state = fixture.files();
            let error = revert_shown().unwrap_err();
            assert!(error.contains("in the way"), "{what}: {error}");
            assert_eq!(fixture.files(), state, "{what}: refused");
        }
    }
}

#[test]
fn a_file_where_head_has_a_folder_comes_back_and_can_be_undone() {
    let fixture = Fixture::new(&[("place", b"1\n2\n3\n")]);
    let base_state = fixture.files();
    let place = fixture.dir.path().join("place");
    fs::remove_file(&place).unwrap();
    fs::create_dir(&place).unwrap();
    fixture.write("place/new.txt", "new\n");
    commit(&fixture.repo);
    fs::remove_dir_all(&place).unwrap();
    fixture.write("place", "1\ntwo\n3\n");
    let mut index = fixture.repo.index().unwrap();
    index.remove_path(Path::new("place/new.txt")).unwrap();
    index.add_path(Path::new("place")).unwrap();
    index.write().unwrap();
    let changed_state = fixture.files();

    let revert = fixture.revert("place", None).unwrap();
    assert_eq!(fixture.files(), base_state);
    fixture.undo(&revert).unwrap();
    assert_eq!(fixture.files(), changed_state);
}

#[cfg(unix)]
struct Locked(std::path::PathBuf);

#[cfg(unix)]
impl Locked {
    fn new(file: &Path) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let folder = file.parent().unwrap().to_path_buf();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o555)).unwrap();
        Self(folder)
    }
}

#[cfg(unix)]
impl Drop for Locked {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[cfg(windows)]
struct Locked(#[allow(dead_code)] fs::File);

#[cfg(windows)]
impl Locked {
    fn new(file: &Path) -> Self {
        use std::os::windows::fs::OpenOptionsExt;
        let read_and_write_but_not_delete = 1 | 2;
        let mut open = fs::OpenOptions::new();
        open.read(true).share_mode(read_and_write_but_not_delete);
        Self(open.open(file).unwrap())
    }
}

fn renamed(old: &str, new: &str) -> Fixture {
    let fixture = Fixture::new(&[
        (old, b"1\n2\n3\n4\n5\n6\n7\n8\n"),
        ("dir/keep.txt", b"keep\n"),
    ]);
    let at = |path: &str| fixture.dir.path().join(path);
    fs::rename(at(old), at(new)).unwrap();
    commit(&fixture.repo);
    fixture
}

#[test]
fn a_rename_whose_new_file_cannot_be_deleted_stays_as_it_is() {
    let fixture = renamed("old.txt", "dir/new.txt");
    let state = fixture.files();
    let locked = Locked::new(&fixture.dir.path().join("dir/new.txt"));
    let error = fixture.revert("dir/new.txt", None).unwrap_err();
    drop(locked);
    assert!(error.contains("dir/new.txt"), "{error}");
    assert_eq!(fixture.files(), state);
}

#[cfg(unix)]
#[test]
fn a_rename_that_stops_halfway_goes_back_to_where_it_began() {
    let fixture = renamed("dir/old.txt", "new.txt");
    let state = fixture.files();
    let locked = Locked::new(&fixture.dir.path().join("dir/old.txt"));
    fixture.revert("new.txt", None).unwrap_err();
    drop(locked);
    assert_eq!(fixture.files(), state, "the revert");

    let fixture = renamed("old.txt", "dir/new.txt");
    let revert = fixture.revert("dir/new.txt", None).unwrap();
    let state = fixture.files();
    let locked = Locked::new(&fixture.dir.path().join("dir/new.txt"));
    fixture.undo(&revert).unwrap_err();
    drop(locked);
    assert_eq!(fixture.files(), state, "the undo");
    fixture.undo(&revert).unwrap();
}

#[test]
fn an_undo_never_writes_into_the_git_folder() {
    let fixture = Fixture::new(&[("f.txt", b"1\n")]);
    let file = RevertedPath {
        path: ".git/hooks/post-checkout".to_string(),
        before: Some(StoredContent {
            symlink: false,
            permissions: None,
            blob: fixture.repo.blob(b"echo\n").unwrap().to_string(),
        }),
        after: None,
    };
    let undo = RevertTarget::open(fixture.path(), base())
        .unwrap()
        .undo(&[file]);
    assert!(undo.unwrap_err().contains("belongs to Git"));
    assert!(!fixture.repo.path().join("hooks/post-checkout").exists());
}

#[test]
fn a_file_that_changed_since_the_diff_or_the_revert_is_left_alone() {
    let fixture = Fixture::new(&[("f.txt", b"1\n2\n3\n")]);
    fixture.write("f.txt", "1\ntwo\n3\n");
    let (shown, id) = (fixture.shown("f.txt"), fixture.content_id("f.txt"));
    assert_eq!(shown.content_id.as_deref(), Some(id.as_str()));
    fixture.write("f.txt", "1\ntwo\n3\n4\n");
    for hunk in [None, Some(hunk_of(&shown, 0))] {
        let error = revert_change(fixture.path(), base(), "f.txt", &id, hunk).unwrap_err();
        assert!(error.contains("has changed since"), "{error}");
        assert_eq!(fixture.read("f.txt"), b"1\ntwo\n3\n4\n");
    }

    for hunk in [None, Some(hunk_of(&fixture.shown("f.txt"), 0))] {
        let revert = fixture.revert("f.txt", hunk).unwrap();
        fixture.write("f.txt", "the agent went on\n");
        let error = fixture.undo(&revert).unwrap_err();
        assert!(error.contains("has changed since"), "{error}");
        assert_eq!(fixture.read("f.txt"), b"the agent went on\n");
        fixture.write("f.txt", "1\ntwo\n3\n4\n");
    }
}

#[test]
fn one_hunk_is_refused_where_only_the_whole_file_can_go_back() {
    let fixture = Fixture::new(&[("picture.png", b"\x89PNG\0one")]);
    fixture.write("new.txt", "new\n");
    fixture.write("picture.png", b"\x89PNG\0two");
    let state = fixture.files();
    let new_file = hunk_of(&fixture.shown("new.txt"), 0);
    for path in ["new.txt", "picture.png"] {
        let error = fixture.revert(path, Some(new_file)).unwrap_err();
        assert!(error.contains("only the whole file"), "{error}");
    }
    assert_eq!(fixture.files(), state);

    let too_many_lines = "x\n".repeat(MAX_DIFF_COMBINED_LINES);
    let too_many_bytes = "x".repeat(MAX_DIFF_COMBINED_BYTES);
    for (committed, now) in [
        ("1\n", &too_many_lines),
        ("1\n", &too_many_bytes),
        (too_many_lines.as_str(), &"2\n".to_string()),
    ] {
        let fixture = Fixture::new(&[("f.txt", b"1\n")]);
        fixture.write("f.txt", committed);
        if committed != "1\n" {
            commit(&fixture.repo);
        }
        fixture.write("f.txt", now);
        let error = fixture.revert("f.txt", Some(new_file)).unwrap_err();
        assert!(error.contains("only the whole file"), "{error}");
        assert_eq!(fixture.read("f.txt"), now.as_bytes());
        fixture.revert("f.txt", None).unwrap();
        assert_eq!(fixture.read("f.txt"), b"1\n");
    }
}

#[test]
fn a_file_that_a_git_filter_writes_is_refused() {
    let attributes: &[u8] = b"*.bin filter=lfs diff=lfs merge=lfs -text\nplain.bin -filter\n";
    let fixture = Fixture::new(&[
        (".gitattributes", attributes),
        ("asset.bin", b"version https://git-lfs.example/spec/v1\n"),
        ("plain.bin", b"plain\n"),
    ]);
    fixture.write("asset.bin", "the asset itself\n");
    fixture.write("plain.bin", "changed\n");
    let hunk = hunk_of(&fixture.shown("asset.bin"), 0);
    for hunk in [None, Some(hunk)] {
        let error = fixture.revert("asset.bin", hunk).unwrap_err();
        assert!(error.contains("`filter`"), "{error}");
    }
    assert_eq!(fixture.read("asset.bin"), b"the asset itself\n");
    fixture.revert("plain.bin", None).unwrap();
    assert_eq!(fixture.read("plain.bin"), b"plain\n");
}

#[cfg(unix)]
#[test]
fn the_executable_bit_and_links_are_kept_and_no_link_is_followed() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};
    let outside = TestDir::new("diff_revert_outside");
    fs::write(outside.path().join("f.txt"), "outside\n").unwrap();
    let fixture = Fixture::new(&[("run.sh", b"one\ntwo\n"), ("dir/f.txt", b"inside\n")]);
    let at = |path: &str| fixture.dir.path().join(path);
    let mode = |path: &str| fs::metadata(at(path)).unwrap().permissions().mode() & 0o777;
    symlink("run.sh", at("link")).unwrap();
    fs::set_permissions(at("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    commit(&fixture.repo);
    let head = fixture.repo.head().unwrap().peel_to_commit().unwrap();
    fixture.repo.branch("base", &head, true).unwrap();

    fixture.write("run.sh", "one\nTWO\n");
    fs::set_permissions(at("run.sh"), fs::Permissions::from_mode(0o750)).unwrap();
    let hunk = hunk_of(&fixture.shown("run.sh"), 0);
    let revert = fixture.revert("run.sh", Some(hunk)).unwrap();
    assert_eq!(
        (fixture.read("run.sh"), mode("run.sh")),
        (b"one\ntwo\n".to_vec(), 0o750)
    );
    fixture.undo(&revert).unwrap();
    fs::set_permissions(at("run.sh"), fs::Permissions::from_mode(0o640)).unwrap();
    let revert = fixture.revert("run.sh", None).unwrap();
    assert_eq!(mode("run.sh") & 0o111, 0o111);
    fixture.undo(&revert).unwrap();
    assert_eq!(
        (fixture.read("run.sh"), mode("run.sh")),
        (b"one\nTWO\n".to_vec(), 0o640)
    );

    let target = outside.path().join("f.txt");
    let not_utf8 = std::ffi::OsStr::from_bytes(b"not-\xff");
    for (path, target) in [
        ("link", target.as_path()),
        ("run.sh", target.as_path()),
        ("link", Path::new(not_utf8)),
    ] {
        fs::remove_file(at(path)).unwrap();
        symlink(target, at(path)).unwrap();
        let revert = fixture.revert(path, None).unwrap();
        let restored = fs::read_link(at(path)).ok();
        assert_eq!(
            restored.as_deref(),
            (path == "link").then(|| Path::new("run.sh"))
        );
        fixture.undo(&revert).unwrap();
        assert_eq!(fs::read_link(at(path)).unwrap(), target);
    }

    fs::remove_dir_all(at("dir")).unwrap();
    symlink(outside.path(), at("dir")).unwrap();
    let error = fixture.revert("dir/f.txt", None).unwrap_err();
    assert!(error.contains("in the way"), "{error}");
    assert_eq!(fs::read(target).unwrap(), b"outside\n");
}

#[test]
fn only_a_worktree_whose_agent_is_not_mid_turn_is_changed() {
    let _db = crate::db::test_support::isolated();
    let fixture = Fixture::new(&[("f.txt", b"one\n")]);
    fixture.write("f.txt", "two\n");
    let id = fixture.content_id("f.txt");
    let node_id = {
        let conn = crate::db::write_conn();
        conn.execute(
            "INSERT INTO meshes (name, path, base_ref) VALUES ('mesh', 'C:/revert-mesh', 'base')",
            [],
        )
        .unwrap();
        let mesh_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO agent_nodes (mesh_id, name, path, provider, status)
             VALUES (?1, 'node', ?2, 'anthropic', 'ready')",
            rusqlite::params![mesh_id, fixture.path()],
        )
        .unwrap();
        conn.last_insert_rowid()
    };
    let set = |column: &str, value: &dyn rusqlite::ToSql| {
        crate::db::write_conn()
            .execute(
                &format!("UPDATE agent_nodes SET {column} = ?1 WHERE id = ?2"),
                rusqlite::params![value, node_id],
            )
            .unwrap();
    };
    let revert = || revert_node_change(node_id, "f.txt", &id, None);

    set("use_worktree", &false);
    assert!(revert().unwrap_err().contains("its own worktree"));
    set("use_worktree", &true);
    set("worktree_name", &"node");
    set("worktree_path", &fixture.path());
    for status in ["running", "awaiting_input", "pending", "spawning"] {
        set("status", &status);
        assert!(
            revert().unwrap_err().contains("middle of a turn"),
            "{status}"
        );
        assert_eq!(fixture.read("f.txt"), b"two\n", "{status}");
    }
    set("status", &"ready");
    let reverted = revert().unwrap();
    assert_eq!(fixture.read("f.txt"), b"one\n");
    set("status", &"running");
    let undo = || undo_node_revert(node_id, &reverted.files);
    assert!(undo().unwrap_err().contains("middle of a turn"));
    set("status", &"ready");
    undo().unwrap();
    assert_eq!(fixture.read("f.txt"), b"two\n");
}
