// Sibling test suite for the owning module. The suite lives in its own
// file so the production module keeps only the declaration below — the
// repo's rust-test-layout gate requires it.

use super::*;
use crate::env::test_helpers::{init_repo_with_commit, TestDir};
use std::path::PathBuf;

/// A repository with the given committed files.
fn repo_with(files: &[(&str, &str)]) -> (TestDir, PathBuf) {
    let dir = TestDir::new("git_tree");
    init_repo_with_commit(dir.path(), files);
    let root = dir.path().to_path_buf();
    (dir, root)
}

/// The committed `.gitignore` is read back for the caller to compare
/// against.
#[test]
fn head_gitignore_content_returns_the_committed_content() {
    let (_dir, root) = repo_with(&[(".gitignore", "node_modules\n")]);

    assert_eq!(
        head_gitignore_content(&root).as_deref(),
        Some(&b"node_modules\n"[..])
    );
}

/// A repository with no committed `.gitignore` has none to report.
#[test]
fn head_gitignore_content_is_none_without_one() {
    let (_dir, root) = repo_with(&[("README.md", "readme\n")]);

    assert!(head_gitignore_content(&root).is_none());
}
