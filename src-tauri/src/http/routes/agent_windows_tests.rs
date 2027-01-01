use crate::http::router::ParsedRequest;
use crate::services::agent_desktop::{token_for, ROUTE_PREFIX};

use super::handle_get;

const NODE: i64 = 918_273;

fn path(node: i64, token: &str, rest: &str) -> String {
    format!("{ROUTE_PREFIX}{node}/{token}{rest}")
}

async fn status(request: ParsedRequest) -> String {
    handle_get(&request).await.status
}

#[tokio::test]
async fn refuses_a_missing_wrong_or_borrowed_token() {
    for target in [
        format!("{ROUTE_PREFIX}{NODE}"),
        path(NODE, "", ""),
        path(NODE, "nope", ""),
        path(NODE, &token_for(NODE + 1), ""),
        path(NODE, &token_for(NODE), "/not-a-window"),
    ] {
        assert_eq!(
            status(ParsedRequest::test_get(&target)).await,
            "403 Forbidden",
            "{target}"
        );
    }
}

#[tokio::test]
async fn refuses_a_peer_that_is_not_this_machine() {
    let mut request = ParsedRequest::test_get(&path(NODE, &token_for(NODE), ""));
    request.peer = "192.168.1.20:5000".parse().unwrap();
    assert_eq!(status(request).await, "403 Forbidden");
}

#[tokio::test]
async fn a_node_that_is_not_running_has_no_windows() {
    for rest in ["", "/42.png"] {
        let request = ParsedRequest::test_get(&path(NODE, &token_for(NODE), rest));
        assert_eq!(status(request).await, "404 Not Found");
    }
}
