use std::path::Path;

use git2::{ObjectType, Repository};

#[cfg(test)]
#[path = "tree_tests.rs"]
mod tests;

pub fn is_repository_root(folder: &Path) -> bool {
    Repository::open(folder).is_ok()
}

pub fn head_gitignore_content(root: &Path) -> Option<Vec<u8>> {
    let repo = Repository::open(root).ok()?;
    let head_commit = repo.head().and_then(|h| h.peel_to_commit()).ok()?;
    let head_tree = head_commit.tree().ok()?;
    let entry = head_tree.get_name(".gitignore")?;
    if entry.kind() != Some(ObjectType::Blob) {
        return None;
    }
    let blob = repo.find_blob(entry.id()).ok()?;
    Some(blob.content().to_vec())
}
