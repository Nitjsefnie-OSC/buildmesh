use super::*;

#[test]
fn the_registered_path_is_read_with_its_variables_expanded() {
    let dirs = registered_dirs();
    assert!(
        dirs.iter().any(|dir| dir
            .to_string_lossy()
            .to_ascii_lowercase()
            .trim_end_matches('\\')
            .ends_with(r"\system32")),
        "the machine's own PATH names System32: {dirs:?}"
    );
}

#[test]
fn a_key_without_a_path_gives_nothing() {
    assert_eq!(
        read_path(HKEY_CURRENT_USER, r"Software\Buildmesh\None"),
        None
    );
}
