use super::*;

#[test]
fn a_moved_head_asks_for_another_look() {
    let error = GitHubError::Api(
        409,
        r#"{"message":"Head branch was modified. Review and try the merge again."}"#.to_string(),
    );
    assert_eq!(
        merge_failure(&error),
        "This pull request has new commits since it was listed. View it again before merging."
    );
}

#[test]
fn any_other_refusal_keeps_what_github_said() {
    for (status, reason) in [
        (409, "Merge conflict"),
        (
            405,
            "Base branch was modified. Review and try the merge again.",
        ),
    ] {
        let error = GitHubError::Api(status, reason.to_string());
        assert_eq!(merge_failure(&error), error.to_string());
        assert!(merge_failure(&error).contains(reason));
    }
}
