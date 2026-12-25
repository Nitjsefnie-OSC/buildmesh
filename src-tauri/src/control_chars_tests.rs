use super::*;
use crate::env::{normalize_relative_worktree_dir, validate_worktree_directory};

#[test]
fn names_the_character_and_where_it_is() {
    let error = reject("run_command", "copy F:\\src\x07erogauge", &[]).unwrap_err();
    assert!(
        error.contains(r"U+0007 (what an unescaped \a becomes)"),
        "{error}"
    );
    assert!(error.contains(r"F:\src<U+0007>erogauge"), "{error}");
    assert!(!error.contains('\x07'), "{error}");
}

#[test]
fn excerpts_around_multibyte_text() {
    let text = format!("{}\x08{}", "é".repeat(60), "ü".repeat(60));
    let error = reject("x", &text, &[]).unwrap_err();
    let expected = format!("\"{}<U+0008>{}\"", "é".repeat(24), "ü".repeat(24));
    assert!(error.contains(&expected), "{error}");
}

#[test]
fn accepts_plain_text_and_allowed_layout() {
    assert_eq!(reject("x", r"F:\src\aerogauge – ü", &[]), Ok(()));
    assert_eq!(reject("x", "a\tb\nc", TEXT_LAYOUT), Ok(()));
    assert!(reject("x", "a\tb", &[]).is_err());
}

#[test]
fn worktree_directory_rejects_control_characters() {
    for bad in [
        "..\x07pi-worktrees",
        "/src\x07pi",
        "C:/src\tools",
        "wt\u{85}x",
    ] {
        let err = validate_worktree_directory("/repo/mesh", Some(bad))
            .expect_err(&format!("{bad:?} must be rejected"));
        assert!(err.contains("control character"), "got: {err}");
    }
    normalize_relative_worktree_dir("..\x07pi")
        .expect_err("the application default uses the same rule");
}

#[test]
fn custom_commands_and_the_worktree_environment_refuse_bel_and_keep_tabs() {
    use crate::models::{validate_mesh_custom_commands, MeshCommand, WorktreeEnvironment};
    let custom = |command: &str| {
        validate_mesh_custom_commands(&[MeshCommand {
            name: "Test".into(),
            command: command.into(),
        }])
    };
    let setup = |command: &str| {
        crate::services::worktree_env::validate(&WorktreeEnvironment {
            setup_command: Some(command.into()),
            variables: vec![],
        })
    };
    assert!(custom("F:\\src\x07pi").unwrap_err().contains("U+0007"));
    assert!(setup("F:\\src\x07pi").unwrap_err().contains("U+0007"));
    assert_eq!(custom("a\tb").unwrap()[0].command, "a\tb");
    assert_eq!(
        setup("a\tb").unwrap().setup_command.as_deref(),
        Some("a\tb")
    );
}

#[test]
fn a_new_worktree_at_a_corrupted_path_is_refused_with_the_cause() {
    let dir = tempfile::tempdir().unwrap();
    git2::Repository::init(dir.path()).unwrap();
    let target = dir.path().join("..\x07pi").join("node");
    let error = crate::git::worktree::create_git_worktree(
        &dir.path().to_string_lossy(),
        &target.to_string_lossy(),
        "node",
        "branched",
        "HEAD",
    )
    .unwrap_err();
    assert!(error.contains("U+0007"), "{error}");
}
