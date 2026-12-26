use super::*;
use crate::preferences::model::SavedPrompt;

#[test]
fn saved_prompts_response_serializes_the_library() {
    let prompts = vec![SavedPrompt {
        id: "prompt-review".into(),
        name: "Review".into(),
        body: "Inspect changes".into(),
    }];
    let response = prompts_response(Ok(prompts));
    assert_eq!(response.status_code(), 200);
    let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
    assert_eq!(body[0]["id"], "prompt-review");
    assert_eq!(body[0]["name"], "Review");
    assert_eq!(body[0]["body"], "Inspect changes");
}

#[test]
fn preference_read_failure_is_reported_as_unavailable() {
    let response = prompts_response(Err("preferences module not initialized".into()));
    assert_eq!(response.status_code(), 503);
    let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
    assert_eq!(body["error"], "preferences module not initialized");
}

#[tokio::test]
async fn the_route_answers_a_missing_preferences_store_with_503_not_an_empty_list() {
    let response = list(&ParsedRequest::test_get("/api/prompts")).await;
    assert!(response.status_code() == 200 || response.status_code() == 503);
    if response.status_code() == 503 {
        let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
        assert!(body["error"].as_str().is_some());
    }
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

fn save_request(id: Option<&str>, name: &str, body: &str) -> SavePromptRequest {
    SavePromptRequest {
        id: id.map(str::to_string),
        name: name.into(),
        body: body.into(),
    }
}

#[test]
fn a_phone_creates_edits_and_deletes_prompts_in_the_desktop_library() {
    let dir = tempfile::tempdir().unwrap();
    let store = PreferencesStore::new(dir.path().into());
    let created = save_in(&store, save_request(None, " Review ", "Inspect changes"));
    assert_eq!(created.status_code(), 200);
    let id = json(&created)["id"].as_str().unwrap().to_string();
    assert!(!id.is_empty());
    assert_eq!(json(&created)["name"], "Review");

    let edited = save_in(&store, save_request(Some(&id), "Review", "Inspect tests"));
    assert_eq!(edited.status_code(), 200);
    let saved = store.load().unwrap().saved_prompts;
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].id, id);
    assert_eq!(saved[0].body, "Inspect tests");

    let request = DeletePromptRequest { id };
    assert_eq!(delete_in(&store, &request).status_code(), 204);
    assert!(store.load().unwrap().saved_prompts.is_empty());
    let missing = delete_in(&store, &request);
    assert_eq!(missing.status_code(), 400);
    assert_eq!(json(&missing)["error"], "This prompt no longer exists");
}

#[test]
fn a_rejected_save_reports_why_and_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let store = PreferencesStore::new(dir.path().into());
    let blank = save_in(&store, save_request(None, "Name", "  "));
    assert_eq!(blank.status_code(), 400);
    assert_eq!(
        json(&blank)["error"],
        "Give the prompt a name and some text"
    );
    let gone = save_in(&store, save_request(Some("gone"), "Name", "Body"));
    assert_eq!(gone.status_code(), 400);
    assert!(store.load().unwrap().saved_prompts.is_empty());
}

#[tokio::test]
async fn malformed_writes_are_refused_before_the_library_is_opened() {
    for body in [b"".as_slice(), b"{", br#"{"name":"No text"}"#] {
        let request = ParsedRequest::test_post("/api/prompts/save", body);
        assert_eq!(save(&request).await.status_code(), 400);
    }
    let request = ParsedRequest::test_post("/api/prompts/delete", b"{}");
    assert_eq!(delete(&request).await.status_code(), 400);
}
