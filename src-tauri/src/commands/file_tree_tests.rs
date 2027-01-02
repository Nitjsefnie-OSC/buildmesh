use super::*;
use std::cell::RefCell;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

fn scratch() -> tempfile::TempDir {
    tempfile::tempdir().expect("temp dir")
}

fn write_file(path: &Path) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("parent dir");
    }
    fs::write(path, b"x").expect("write file");
}

fn child<'a>(entries: &'a [FileNode], name: &str) -> &'a FileNode {
    entries
        .iter()
        .find(|entry| entry.name == name)
        .unwrap_or_else(|| panic!("missing child {name}"))
}

fn names(entries: &[FileNode]) -> Vec<&str> {
    entries.iter().map(|entry| entry.name.as_str()).collect()
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn list(path: &str) -> Vec<FileNode> {
    let mut listings = list_directories_blocking(vec![path.to_string()]);
    assert_eq!(listings.len(), 1);
    let listing = listings.remove(0);
    assert_eq!(listing.path, path);
    assert_eq!(listing.error, None);
    listing.entries
}

#[test]
fn listing_sorts_directories_first_then_name_and_keeps_dot_names() {
    let dir = scratch();
    write_file(&dir.path().join("b.txt"));
    write_file(&dir.path().join("a.txt"));
    write_file(&dir.path().join("m_dir").join("child.txt"));
    fs::create_dir(dir.path().join("a_dir")).unwrap();
    write_file(&dir.path().join(".gitignore"));
    write_file(&dir.path().join(".github").join("ci.yml"));
    write_file(&dir.path().join(".git").join("config"));

    let entries = list(&text(dir.path()));

    assert_eq!(
        names(&entries),
        [".github", "a_dir", "m_dir", ".gitignore", "a.txt", "b.txt"]
    );
    assert!(child(&entries, ".github").is_dir);
    assert!(child(&entries, "a_dir").is_dir);
    assert!(!child(&entries, ".gitignore").is_dir);
}

#[test]
fn the_git_file_of_a_worktree_is_not_listed() {
    let dir = scratch();
    write_file(&dir.path().join(".git"));
    write_file(&dir.path().join("a.txt"));

    assert_eq!(names(&list(&text(dir.path()))), ["a.txt"]);
}

#[test]
fn a_listed_directory_opens_by_its_own_path_at_any_depth() {
    let dir = scratch();
    let levels = ["l1", "l2", "l3", "l4", "l5", "l6"];
    let deepest = levels
        .iter()
        .fold(dir.path().to_path_buf(), |path, name| path.join(name));
    write_file(&deepest.join("leaf.txt"));

    let mut path = text(dir.path());
    for level in levels {
        let entries = list(&path);
        assert_eq!(names(&entries), [level]);
        path = entries[0].path.clone();
    }
    assert_eq!(names(&list(&path)), ["leaf.txt"]);
}

#[test]
fn a_dependency_directory_costs_one_entry_until_it_is_asked_for() {
    let dir = scratch();
    let modules = dir.path().join("node_modules");
    for index in 0..50 {
        write_file(&modules.join(format!("p{index:02}")).join("index.js"));
    }
    write_file(&dir.path().join("package.json"));

    let root = text(dir.path());
    let listings = list_directories_blocking(vec![root]);

    assert_eq!(listings.len(), 1);
    assert_eq!(
        names(&listings[0].entries),
        ["node_modules", "package.json"]
    );
    assert_eq!(list(&listings[0].entries[0].path).len(), 50);
}

#[test]
fn one_unreadable_path_leaves_the_other_listings_whole() {
    let dir = scratch();
    write_file(&dir.path().join("sub").join("a.txt"));
    write_file(&dir.path().join("b.txt"));
    let root = text(dir.path());
    let gone = format!("{root}/gone");
    let file = format!("{root}/b.txt");
    let sub = format!("{root}/sub");

    let listings =
        list_directories_blocking(vec![gone.clone(), root.clone(), file.clone(), sub.clone()]);

    let paths: Vec<&str> = listings.iter().map(|entry| entry.path.as_str()).collect();
    assert_eq!(paths, [&gone, &root, &file, &sub]);
    assert!(listings[0]
        .error
        .as_ref()
        .is_some_and(|error| error.contains("does not exist")));
    assert_eq!(names(&listings[1].entries), ["sub", "b.txt"]);
    assert!(listings[2]
        .error
        .as_ref()
        .is_some_and(|error| error.contains("is not a directory")));
    assert_eq!(names(&listings[3].entries), ["a.txt"]);
    assert!(listings[1].error.is_none() && listings[3].error.is_none());
}

#[test]
fn a_directory_that_cannot_be_opened_is_an_error_and_not_an_empty_listing() {
    let dir = scratch();
    let file = dir.path().join("plain.txt");
    write_file(&file);

    assert!(list_sorted_children(&file, &entry_is_directory).is_err());
}

#[test]
fn guest_prefix_replaces_the_host_prefix() {
    let dir = scratch();
    write_file(&dir.path().join("sub").join("a.txt"));

    let root = read_entries("/guest/repo", &text(dir.path()), &entry_is_directory).expect("root");
    assert_eq!(child(&root, "sub").path, "/guest/repo/sub");

    let sub = read_entries(
        "/guest/repo/sub",
        &text(&dir.path().join("sub")),
        &entry_is_directory,
    )
    .expect("sub");
    assert_eq!(child(&sub, "a.txt").path, "/guest/repo/sub/a.txt");
}

#[test]
fn unmatched_host_prefix_falls_back_to_the_host_path() {
    let dir = scratch();
    let path = dir.path().join("a.txt");

    let node = file_node(
        ListedEntry {
            path: path.clone(),
            name: "a.txt".into(),
            is_dir: false,
        },
        "/guest/repo",
        "NOT-A-PREFIX",
    );

    assert_eq!(
        node.path,
        text(&path).replace(std::path::MAIN_SEPARATOR, "/")
    );
}

#[cfg(unix)]
#[test]
fn a_backslash_in_a_unix_name_survives_the_listing() {
    let dir = scratch();
    write_file(&dir.path().join("a\\b").join("leaf.txt"));

    let entries = list(&text(dir.path()));

    assert_eq!(names(&list(&entries[0].path)), ["leaf.txt"]);
}

#[test]
fn metadata_failure_sorts_and_renders_as_a_file() {
    let dir = scratch();
    let target = scratch();
    fs::create_dir(dir.path().join("a_dir")).unwrap();
    write_file(&target.path().join("secret.txt"));
    link_directory(target.path(), &dir.path().join("z_dir")).expect("directory link");
    write_file(&dir.path().join("m_file"));

    let classify = |path: &Path| {
        if path.file_name() == Some(OsStr::new("z_dir")) {
            // Stand-in for `Path::is_dir`'s false result on a metadata error.
            false
        } else {
            entry_is_directory(path)
        }
    };
    let host = text(dir.path());
    let entries = read_entries(&host, &host, &classify).expect("list");

    assert_eq!(names(&entries), ["a_dir", "m_file", "z_dir"]);
    assert!(!child(&entries, "z_dir").is_dir);
    assert!(child(&entries, "a_dir").is_dir);
}

fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks are not supported on this platform",
        ))
    }
}

fn symlink_file(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks are not supported on this platform",
        ))
    }
}

/// A directory link the host can create. Windows without symlink privilege
/// still has junctions, and Rust reports those as symlinks whose `file_type`
/// does not follow the target. `Path::is_dir` does.
fn link_directory(target: &Path, link: &Path) -> std::io::Result<()> {
    match symlink_dir(target, link) {
        Err(err) if err.raw_os_error() == Some(1314) => directory_junction(target, link),
        other => other,
    }
}

fn directory_junction(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use crate::process_util::command_no_window;

        let _guard = crate::env::ENV_LOCK.lock().expect("env lock");
        let link_arg = link.to_string_lossy().into_owned();
        let target_arg = target.to_string_lossy().into_owned();
        let status = command_no_window("cmd.exe")
            .args(["/c", "mklink", "/J", &link_arg, &target_arg])
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!(
                "mklink /J failed with {status}"
            )))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "directory junctions are Windows-only",
        ))
    }
}

#[test]
fn symlink_to_a_directory_sorts_and_expands_as_a_directory() {
    let dir = scratch();
    let real_dir = dir.path().join("real_dir");
    write_file(&real_dir.join("nested.txt"));
    let real_file = dir.path().join("real_file");
    write_file(&real_file);
    fs::create_dir(dir.path().join("z_dir")).unwrap();
    write_file(&dir.path().join("a_file"));

    let link_dir = dir.path().join("m_link");
    link_directory(&real_dir, &link_dir).expect("directory link");

    let link_type = fs::symlink_metadata(&link_dir)
        .expect("link metadata")
        .file_type();
    assert!(
        link_type.is_symlink(),
        "the directory link must be a symlink or junction, not a real directory"
    );
    assert!(
        link_dir.is_dir(),
        "Path::is_dir follows a directory symlink or junction"
    );
    assert!(
        !link_type.is_dir(),
        "file_type does not follow a directory symlink or junction"
    );

    let mut file_names = vec!["a_file", "real_file"];
    let link_file = dir.path().join("b_link");
    let dangling = dir.path().join("dangling");
    match symlink_file(&real_file, &link_file) {
        Ok(()) => {
            symlink_file(&dir.path().join("missing-target"), &dangling).expect("dangling symlink");
            assert!(!dangling.is_dir(), "a dangling symlink is not a directory");
            file_names = vec!["a_file", "b_link", "dangling", "real_file"];
        }
        Err(err) if err.raw_os_error() == Some(1314) => {
            assert_eq!(err.raw_os_error(), Some(1314));
        }
        Err(err) => panic!("could not create a file symlink: {err}"),
    }

    let entries = list(&text(dir.path()));

    // Followed: m_link is a directory, with real_dir and z_dir. file_type
    // would leave m_link in the file group.
    let mut expected = vec!["m_link", "real_dir", "z_dir"];
    expected.extend(file_names);
    assert_eq!(names(&entries), expected);
    assert!(child(&entries, "m_link").is_dir);
    assert_eq!(
        names(&list(&child(&entries, "m_link").path)),
        ["nested.txt"]
    );
    if entries.iter().any(|entry| entry.name == "b_link") {
        assert!(!child(&entries, "b_link").is_dir);
        assert!(!child(&entries, "dangling").is_dir);
    }
}

#[test]
fn only_symlink_entries_are_classified() {
    let dir = scratch();
    let real_dir = dir.path().join("real_dir");
    write_file(&real_dir.join("nested.txt"));
    let real_file = dir.path().join("real_file");
    write_file(&real_file);
    write_file(&dir.path().join("a_file"));
    write_file(&dir.path().join(".hidden"));

    let mut symlinks = vec![dir.path().join("m_link"), dir.path().join(".hidden_link")];
    for link in &symlinks {
        link_directory(&real_dir, link).expect("directory link");
    }

    let mut file_names = vec![".hidden", "a_file", "real_file"];
    let link_file = dir.path().join("b_link");
    let dangling = dir.path().join("dangling");
    match symlink_file(&real_file, &link_file) {
        Ok(()) => {
            symlink_file(&dir.path().join("missing-target"), &dangling).expect("dangling symlink");
            symlinks.extend([link_file, dangling]);
            file_names = vec![".hidden", "a_file", "b_link", "dangling", "real_file"];
        }
        Err(err) if err.raw_os_error() == Some(1314) => {}
        Err(err) => panic!("could not create a file symlink: {err}"),
    }

    let classified = RefCell::new(Vec::<PathBuf>::new());
    let classify = |path: &Path| {
        classified.borrow_mut().push(path.to_path_buf());
        entry_is_directory(path)
    };
    let host = text(dir.path());
    let entries = read_entries(&host, &host, &classify).expect("list");

    let mut seen = classified.take();
    seen.sort();
    symlinks.sort();
    assert_eq!(
        seen, symlinks,
        "each symlink entry is classified exactly once"
    );

    let mut expected = vec![".hidden_link", "m_link", "real_dir"];
    expected.extend(file_names);
    assert_eq!(names(&entries), expected);
}
