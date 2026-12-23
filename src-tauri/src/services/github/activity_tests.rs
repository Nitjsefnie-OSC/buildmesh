use super::*;
use std::io::{BufRead, BufReader, Write};

type Reply = (&'static str, Option<&'static str>, String);

fn serve(replies: Vec<Reply>) -> (GitHubClient, std::thread::JoinHandle<Vec<String>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        replies
            .into_iter()
            .map(|(status, etag, body)| {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = String::new();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    request.push_str(&line);
                }
                let etag = etag.map_or(String::new(), |etag| format!("ETag: {etag}\r\n"));
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\n{etag}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
                request
            })
            .collect()
    });
    (GitHubClient::for_test(&base, "fake").unwrap(), served)
}

fn item(number: i64, updated_at: &str) -> serde_json::Value {
    serde_json::json!({
        "number": number,
        "title": format!("Item {number}"),
        "html_url": format!("https://github.com/acme/demo/issues/{number}"),
        "user": { "login": "octocat" },
        "created_at": "2026-12-14T09:00:00Z",
        "updated_at": updated_at,
        "closed_at": null,
    })
}

fn body(items: &[serde_json::Value]) -> String {
    serde_json::to_string(items).unwrap()
}

fn start() -> ActivityCursor {
    ActivityCursor {
        since: "2026-12-14T08:00:00Z".to_string(),
        etag: None,
        seen: Vec::new(),
    }
}

fn changed(activity: RepoActivity) -> (Vec<i64>, ActivityCursor) {
    match activity {
        RepoActivity::Changed { fresh, next } => {
            (fresh.iter().map(|item| item.number).collect(), next)
        }
        other => panic!("expected a change, got {other:?}"),
    }
}

#[test]
fn an_unchanged_repository_is_asked_conditionally_and_only_new_versions_are_fresh() {
    let first = item(1, "2026-12-14T09:00:00Z");
    let (client, served) = serve(vec![
        (
            "200 OK",
            Some("W/\"a\""),
            body(std::slice::from_ref(&first)),
        ),
        ("304 Not Modified", None, String::new()),
        (
            "200 OK",
            Some("W/\"b\""),
            body(&[first, item(2, "2026-12-14T09:05:00Z")]),
        ),
    ]);

    let (fresh, next) = changed(client.repo_activity("acme", "demo", &start()).unwrap());
    assert_eq!(fresh, [1]);
    assert_eq!(
        client.repo_activity("acme", "demo", &next).unwrap(),
        RepoActivity::Unchanged
    );
    let (fresh, _) = changed(client.repo_activity("acme", "demo", &next).unwrap());
    assert_eq!(fresh, [2]);

    let requests: Vec<String> = served
        .join()
        .unwrap()
        .iter()
        .map(|request| request.to_lowercase())
        .collect();
    assert!(requests[0].starts_with(
        "get /repos/acme/demo/issues?state=all&sort=updated&direction=asc&per_page=100&since=2026-12-14t08:00:00z "
    ));
    assert!(!requests[0].contains("if-none-match"));
    assert!(requests[1].contains("if-none-match: w/\"a\""));
    assert_eq!(
        requests[0].lines().next(),
        requests[1].lines().next(),
        "an entity tag only answers for the address it came from"
    );
}

#[test]
fn a_full_page_continues_from_its_last_change_and_a_long_window_rolls_forward() {
    let full: Vec<_> = (1..=100)
        .map(|number| item(number, &format!("2026-12-14T09:{:02}:00Z", number / 2)))
        .collect();
    let rest: Vec<_> = std::iter::once(full[99].clone())
        .chain((101..=125).map(|number| item(number, "2026-12-14T10:00:00Z")))
        .collect();
    let (client, served) = serve(vec![
        ("200 OK", Some("\"a\""), body(&full)),
        ("200 OK", Some("\"b\""), body(&rest)),
    ]);

    let (fresh, next) = changed(client.repo_activity("acme", "demo", &start()).unwrap());

    assert_eq!(fresh, (1..=125).collect::<Vec<i64>>());
    assert_eq!(next.since, "2026-12-14T10:00:00Z");
    assert_eq!(next.etag, None);
    assert!(served.join().unwrap()[1].contains("since=2026-12-14T09:50:00Z"));
}

#[test]
fn a_page_of_changes_in_one_second_still_moves_forward() {
    assert_eq!(
        window_after("2026-12-14T09:00:00Z", "2026-12-14T09:00:00Z"),
        "2026-12-14T09:00:01Z"
    );
}

#[test]
fn a_repository_that_refuses_the_list_differs_from_a_rate_limit() {
    let (client, served) = serve(vec![
        ("410 Gone", None, "Issues are disabled".to_string()),
        ("403 Forbidden", None, "API rate limit exceeded".to_string()),
    ]);
    assert_eq!(
        client.repo_activity("acme", "demo", &start()).unwrap(),
        RepoActivity::Unavailable
    );
    assert!(client.repo_activity("acme", "demo", &start()).is_err());
    served.join().unwrap();
}
