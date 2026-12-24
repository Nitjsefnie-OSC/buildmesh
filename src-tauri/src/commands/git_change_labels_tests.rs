use super::super::diff::{node_changed_files_blocking, node_changed_summary_blocking};
use super::super::git::{
    get_git_status_blocking, get_git_summary_blocking, ChangedFileList, GitSummary,
};
use crate::env::test_helpers::{init_repo_with_commit, TestDir};
use std::fs;
use std::path::Path;

fn node_at(path: &str) -> i64 {
    let mesh =
        crate::db::create_mesh_with_base_ref_and_worktree("labels", path, "HEAD", false).unwrap();
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "labels",
        path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "anthropic",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap()
    .id
}

fn labels(list: &ChangedFileList) -> Vec<(String, String)> {
    let mut labels: Vec<_> = list
        .files
        .iter()
        .map(|file| {
            let json = serde_json::to_value(file).unwrap();
            let mut label = file.status.clone();
            for flag in ["binary", "symlink"] {
                match json.get(flag) {
                    None => {}
                    Some(value) => {
                        assert_eq!(value, true, "{flag} is left out unless it is true");
                        label = format!("{label} {flag}");
                    }
                }
            }
            (file.path.clone(), label)
        })
        .collect();
    labels.sort();
    labels
}

fn expected(rows: &[(&str, &str)]) -> Vec<(String, String)> {
    rows.iter()
        .map(|(path, label)| (path.to_string(), label.to_string()))
        .collect()
}

fn counts(summary: &GitSummary) -> [usize; 4] {
    [
        summary.total,
        summary.added,
        summary.modified,
        summary.deleted,
    ]
}

fn stage(repo: &git2::Repository, path: &str) {
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(path)).unwrap();
    index.write().unwrap();
}

#[test]
fn both_lists_give_untracked_and_binary_files_the_same_label() {
    let _db = crate::db::test_support::isolated();
    let td = TestDir::new("change-labels");
    let root = td.path();
    let repo = init_repo_with_commit(
        root,
        &[
            ("cached.txt", "one\n"),
            ("changed.png", "\0before"),
            ("edited.txt", "one\n"),
            ("gone.png", "\0gone"),
            ("staged_then_deleted.txt", "one\n"),
        ],
    );
    fs::write(root.join("changed.png"), b"\x89PNG\0\xff").unwrap();
    fs::write(root.join("edited.txt"), "two\n").unwrap();
    fs::remove_file(root.join("gone.png")).unwrap();
    fs::write(root.join("large.bin"), vec![0u8; 70_000]).unwrap();
    fs::write(root.join("loose.txt"), "new\n").unwrap();
    fs::write(root.join("new.png"), b"\x89PNG\0\xff").unwrap();
    fs::write(root.join("staged.png"), b"\x89PNG\0\xff").unwrap();
    fs::write(root.join("staged.txt"), "new\n").unwrap();
    fs::write(root.join("staged_then_deleted.txt"), "two\n").unwrap();
    fs::write(root.join("staged_then_edited.txt"), "new\n").unwrap();
    for path in [
        "staged.png",
        "staged.txt",
        "staged_then_deleted.txt",
        "staged_then_edited.txt",
    ] {
        stage(&repo, path);
    }
    fs::remove_file(root.join("staged_then_deleted.txt")).unwrap();
    fs::write(root.join("staged_then_edited.txt"), "new\nmore\n").unwrap();
    let mut index = repo.index().unwrap();
    index.remove_path(Path::new("cached.txt")).unwrap();
    index.write().unwrap();

    let path = root.to_string_lossy().into_owned();
    let node_id = node_at(&path);
    let uncommitted = get_git_status_blocking(path.clone()).unwrap();
    let since_base = node_changed_files_blocking(node_id).unwrap();

    let expected = expected(&[
        ("cached.txt", "deleted"),
        ("changed.png", "modified binary"),
        ("edited.txt", "modified"),
        ("gone.png", "deleted binary"),
        ("large.bin", "untracked binary"),
        ("loose.txt", "untracked"),
        ("new.png", "untracked binary"),
        ("staged.png", "added binary"),
        ("staged.txt", "added"),
        ("staged_then_deleted.txt", "deleted"),
        ("staged_then_edited.txt", "added"),
    ]);
    assert_eq!(labels(&uncommitted), expected);
    assert_eq!(labels(&since_base), expected);

    for summary in [
        uncommitted.summary,
        since_base.summary,
        get_git_summary_blocking(path).unwrap(),
        node_changed_summary_blocking(node_id).unwrap(),
    ] {
        assert_eq!(counts(&summary), [11, 6, 2, 3]);
    }
}

#[cfg(unix)]
#[test]
fn both_lists_name_a_symlink_whatever_it_points_at() {
    use std::os::unix::fs::symlink;

    let _db = crate::db::test_support::isolated();
    let td = TestDir::new("symlink-labels");
    let root = td.path();
    let repo = init_repo_with_commit(
        root,
        &[
            ("directory/inside.txt", "one\n"),
            ("from_binary.png", "\0before"),
            ("from_text.txt", "one\n"),
            ("target.txt", "one\n"),
        ],
    );
    for link in ["dropped", "retargeted", "to_file"] {
        symlink("target.txt", root.join(link)).unwrap();
        stage(&repo, link);
    }
    {
        let signature = git2::Signature::now("test", "test@example.com").unwrap();
        let tree = repo.index().unwrap().write_tree().unwrap();
        let tree = repo.find_tree(tree).unwrap();
        let parent = repo.head().unwrap().peel_to_commit().unwrap();
        repo.commit(
            Some("HEAD"),
            &signature,
            &signature,
            "links",
            &tree,
            &[&parent],
        )
        .unwrap();
    }
    for path in [
        "dropped",
        "from_binary.png",
        "from_text.txt",
        "retargeted",
        "to_file",
    ] {
        fs::remove_file(root.join(path)).unwrap();
    }
    fs::write(root.join("to_file"), "now\nfile\n").unwrap();
    for (link, target) in [
        ("dangling", "/nowhere/at/all"),
        ("directory_link", "directory"),
        ("from_binary.png", "target.txt"),
        ("from_text.txt", "target.txt"),
        ("readable", "target.txt"),
        ("retargeted", "directory/inside.txt"),
        ("staged_link", "target.txt"),
    ] {
        symlink(target, root.join(link)).unwrap();
    }
    stage(&repo, "staged_link");

    let path = root.to_string_lossy().into_owned();
    let node_id = node_at(&path);
    let uncommitted = get_git_status_blocking(path).unwrap();
    let since_base = node_changed_files_blocking(node_id).unwrap();

    assert_eq!(
        labels(&uncommitted),
        expected(&[
            ("dangling", "untracked symlink"),
            ("directory_link", "untracked symlink"),
            ("dropped", "deleted symlink"),
            ("from_binary.png", "modified symlink"),
            ("from_text.txt", "modified symlink"),
            ("readable", "untracked symlink"),
            ("retargeted", "modified symlink"),
            ("staged_link", "added symlink"),
            ("to_file", "modified"),
        ])
    );
    assert_eq!(
        labels(&since_base),
        expected(&[
            ("dangling", "untracked symlink"),
            ("directory_link", "untracked symlink"),
            ("dropped", "deleted symlink"),
            ("from_binary.png", "added symlink"),
            ("from_binary.png", "deleted binary"),
            ("from_text.txt", "added symlink"),
            ("from_text.txt", "deleted"),
            ("readable", "untracked symlink"),
            ("retargeted", "modified symlink"),
            ("staged_link", "added symlink"),
            ("to_file", "added"),
            ("to_file", "deleted symlink"),
        ])
    );
    let to_file = uncommitted
        .files
        .iter()
        .find(|file| file.path == "to_file")
        .unwrap();
    assert_eq!((to_file.additions, to_file.deletions), (2, 1));
}
