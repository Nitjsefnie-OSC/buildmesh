pub const HEADER: &str = "# Agent Harnesses (runtime, local settings, and ephemeral files)";

const WORKTREE_BLOCK: &str = "# Buildmesh worktrees\n.worktrees/\n";

pub const BLOCK: &str = "\
# Agent Harnesses (runtime, local settings, and ephemeral files)\n\
.worktrees/\n\
.codex/\n\
CODEX.local.md\n\
codex.local.md\n\
.agents/hooks.json\n\
.agents/settings.local.json\n\
.agents/tasks/\n\
.agents/memory/\n\
.agents/worktrees/\n\
.agents/sessions/\n\
.agents/tmp/\n\
.agents/*.local.*\n\
AGENTS.local.md\n\
.antigravity/\n\
.antigravitycli/\n\
.gemini/\n\
.opencode/\n\
.open-code/\n\
OPENCODE.local.md\n\
.grok/\n\
GROK.local.md\n\
.mcode/\n\
.dsh/\n\
.kimi/\n\
.cursor/cache/\n\
.cursor/debug/\n\
.cursor/index/\n\
.cursor/tasks/\n\
.cursor/transcripts/\n\
.cursor/worktrees/\n\
.cursor/hooks.json\n\
.cursor-tutor/\n\
CURSOR.local.md\n\
.aider*\n\
.cline/\n\
.roo/\n\
.roomodes.local\n\
.roomodes.local.json\n\
.goose/\n\
.goosehints.local\n\
.windsurf/\n\
.codeium/\n";

pub fn missing_block(gitignore_content: &[u8]) -> Option<&'static str> {
    let haystack = String::from_utf8_lossy(gitignore_content);
    if !haystack.lines().any(|line| line.trim() == HEADER) {
        Some(BLOCK)
    } else if !haystack
        .lines()
        .any(|line| matches!(line.trim(), ".worktrees/" | "/.worktrees/"))
    {
        Some(WORKTREE_BLOCK)
    } else {
        None
    }
}
