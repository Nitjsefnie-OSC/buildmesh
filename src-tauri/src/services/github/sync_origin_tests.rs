use super::*;

#[test]
fn test_parse_owner_repo_ssh_url() {
    for url in [
        "ssh://git@github.com/alondero/buildmesh.git",
        "ssh://git@github.com/alondero/buildmesh",
    ] {
        assert_eq!(
            parse_owner_repo(url),
            Some(("alondero".to_string(), "buildmesh".to_string())),
            "{url}"
        );
    }
}

#[test]
fn parse_owner_repo_reads_back_every_clone_url() {
    for input in [
        "alondero/buildmesh",
        "https://github.com/alondero/buildmesh",
        "git@github.com:alondero/buildmesh",
        "ssh://git@github.com/alondero/buildmesh",
    ] {
        let origin = parse_clone_input(input).unwrap().url;
        assert_eq!(
            parse_owner_repo(&origin),
            Some(("alondero".to_string(), "buildmesh".to_string())),
            "{origin}"
        );
    }
}

#[test]
fn test_parse_owner_repo_ssh_url_invalid() {
    assert_eq!(parse_owner_repo("ssh://git@gitlab.com/foo/bar"), None);
    assert_eq!(
        parse_owner_repo("ssh://git@github.com.example.org/foo/bar"),
        None
    );
    assert_eq!(parse_owner_repo("ssh://git@github.com/foo"), None);
}
