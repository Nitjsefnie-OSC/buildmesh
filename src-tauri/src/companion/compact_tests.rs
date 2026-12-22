use super::compact;
use serde_json::json;

#[test]
fn inventory_keeps_routing_fields_and_drops_private_mesh_columns() {
    let result = compact(json!({
        "meshes": [{"id": 1, "name": "alpha", "path": "/a", "scratchpad": "notes", "color": null, "base_ref": "origin/main"}],
        "nodes": [{"digest": {"id": 7, "waiting_since": null, "needs_feedback": false}, "source_issue": null}],
        "counts": {"ready": 1}
    }));
    assert_eq!(
        result,
        json!({
            "meshes": [{"id": 1, "name": "alpha", "path": "/a", "base_ref": "origin/main"}],
            "nodes": [{"digest": {"id": 7, "needs_feedback": false}}],
            "counts": {"ready": 1}
        })
    );
}

#[test]
fn inspection_keeps_one_copy_of_the_latest_message() {
    let result = compact(json!({
        "node_digest": {"enrichment": {"status": "available", "last_assistant_message": "Which port?"}},
        "transcript": {
            "last_assistant_message": "Which port?",
            "turns": [{"role": "user", "text": "go"}, {"role": "assistant", "text": "Which port?"}]
        }
    }));
    assert_eq!(result.to_string().matches("Which port?").count(), 1);
}

#[test]
fn a_message_outside_the_returned_turns_is_kept() {
    let result = compact(json!({
        "node_digest": {"enrichment": {"last_assistant_message": "Earlier"}},
        "transcript": {"last_assistant_message": "Earlier", "turns": [{"role": "user", "text": "go"}]}
    }));
    assert_eq!(result.to_string().matches("Earlier").count(), 2);
}
