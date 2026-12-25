use crate::commands::mesh_properties::update_mesh_column;

#[test]
fn reviewer_provider_column_validates_and_trims() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("review", "C:/mesh-reviewer-provider").unwrap();

    update_mesh_column(mesh.id, "reviewer_provider".into(), " codex ".into()).unwrap();
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .reviewer_provider
            .as_deref(),
        Some("codex")
    );

    let err =
        update_mesh_column(mesh.id, "reviewer_provider".into(), "terminal".into()).unwrap_err();
    assert!(err.contains("Terminal"), "{err}");
    update_mesh_column(mesh.id, "reviewer_provider".into(), "".into()).unwrap();
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .reviewer_provider,
        None
    );
}

#[test]
fn default_reviewer_provider_prefers_mesh_override_then_default_chain() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("review-chain", "C:/mesh-reviewer-chain").unwrap();
    crate::db::mesh_properties::set_mesh_column(mesh.id, "default_provider", "codex").unwrap();
    assert_eq!(
        crate::commands::mesh::get_default_reviewer_provider_blocking(mesh.id).unwrap(),
        "codex"
    );
    crate::db::mesh_properties::set_mesh_column(mesh.id, "reviewer_provider", "cline").unwrap();
    assert_eq!(
        crate::commands::mesh::get_default_reviewer_provider_blocking(mesh.id).unwrap(),
        "cline"
    );
}

#[test]
fn a_command_with_a_control_character_is_not_stored() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("control-chars", "C:/control-chars").unwrap();
    let error = update_mesh_column(mesh.id, "build_command".into(), "F:\\src\x07pi".into())
        .expect_err("a BEL is a mangled path");
    assert!(error.contains("U+0007"), "{error}");
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id).unwrap().build_command,
        None
    );
}

#[test]
fn a_command_keeps_its_tabs_and_line_breaks() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("layout", "C:/layout").unwrap();
    update_mesh_column(mesh.id, "build_command".into(), "a\tb\nc".into()).unwrap();
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .build_command
            .as_deref(),
        Some("a\tb\nc")
    );
}
