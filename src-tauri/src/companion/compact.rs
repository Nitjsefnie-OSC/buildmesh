use serde_json::{Map, Value};

const MESH_FIELDS: &[&str] = &[
    "id",
    "name",
    "path",
    "base_ref",
    "default_provider",
    "use_worktree",
    "circuit_run_capacity",
];

pub(super) fn compact(mut result: Value) -> Value {
    if let Some(meshes) = result.get_mut("meshes").and_then(Value::as_array_mut) {
        for mesh in meshes.iter_mut().filter_map(Value::as_object_mut) {
            mesh.retain(|field, _| MESH_FIELDS.contains(&field.as_str()));
        }
    }
    drop_repeated_message(&mut result);
    without_nulls(result)
}

fn drop_repeated_message(result: &mut Value) {
    let latest = result
        .pointer("/transcript/turns")
        .and_then(Value::as_array)
        .and_then(|turns| {
            turns
                .iter()
                .rev()
                .find(|turn| turn["role"] == "assistant")?["text"]
                .as_str()
        })
        .map(str::to_owned);
    let Some(latest) = latest else {
        return;
    };
    for owner in ["/transcript", "/node_digest/enrichment"] {
        if let Some(owner) = result.pointer_mut(owner).and_then(Value::as_object_mut) {
            if owner.get("last_assistant_message").and_then(Value::as_str) == Some(&latest) {
                owner.remove("last_assistant_message");
            }
        }
    }
}

fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .into_iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(field, value)| (field, without_nulls(value)))
                .collect::<Map<_, _>>(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(without_nulls).collect()),
        other => other,
    }
}

#[cfg(test)]
#[path = "compact_tests.rs"]
mod tests;
