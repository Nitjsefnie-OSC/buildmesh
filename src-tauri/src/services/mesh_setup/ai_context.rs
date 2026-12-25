use std::path::Path;

use serde_json::{json, Value};

use super::ai_context_gitignore::missing_block;

pub fn missing(folder: &Path) -> Vec<Value> {
    let has_claude_md = folder.join("CLAUDE.md").is_file();
    let has_skills = folder.join(".claude").join("skills").is_dir();
    if !(has_claude_md || has_skills)
        || !crate::git::tree::is_repository_root(folder)
        || !crate::git::project::can_cut_worktrees(&folder.to_string_lossy())
    {
        return Vec::new();
    }
    let mut missing = Vec::new();
    if has_claude_md && !folder.join("AGENTS.md").exists() {
        missing.push(json!({ "path": "AGENTS.md", "symlink_to": "CLAUDE.md" }));
    }
    if has_skills && !folder.join(".agents").join("skills").exists() {
        missing.push(json!({ "path": ".agents/skills", "symlink_to": "../.claude/skills" }));
    }
    let committed = crate::git::tree::head_gitignore_content(folder).unwrap_or_default();
    if let Some(block) = missing_block(&committed) {
        missing.push(json!({ "path": ".gitignore", "append": block }));
    }
    missing
}
