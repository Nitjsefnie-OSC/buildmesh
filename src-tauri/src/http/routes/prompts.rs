use crate::commands::prompt_library::prompts_response;
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::preferences::{ambient_store, prompt_library, PreferencesStore};

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "SavePromptRequest.ts")]
pub struct SavePromptRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    pub name: String,
    pub body: String,
}

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "DeletePromptRequest.ts")]
pub struct DeletePromptRequest {
    pub id: String,
}

pub async fn list(_req: &ParsedRequest) -> Response {
    prompts_response(
        crate::commands::run_blocking("http_list_prompts", || {
            crate::commands::prompt_library::list_blocking()
        })
        .await,
    )
}

pub async fn save(req: &ParsedRequest) -> Response {
    let request: SavePromptRequest = match serde_json::from_slice(&req.body) {
        Ok(request) => request,
        Err(error) => return Response::json_error("400 Bad Request", &error.to_string()),
    };
    mutate("http_save_prompt", move |store| save_in(store, request)).await
}

pub async fn delete(req: &ParsedRequest) -> Response {
    let request: DeletePromptRequest = match serde_json::from_slice(&req.body) {
        Ok(request) => request,
        Err(error) => return Response::json_error("400 Bad Request", &error.to_string()),
    };
    mutate("http_delete_prompt", move |store| {
        delete_in(store, &request)
    })
    .await
}

fn save_in(store: &PreferencesStore, request: SavePromptRequest) -> Response {
    match prompt_library::save(store, request.id, request.name, request.body) {
        Ok(prompt) => crate::http::read_status::serialized_or_500("200 OK", &prompt),
        Err(error) => Response::json_error("400 Bad Request", &error),
    }
}

fn delete_in(store: &PreferencesStore, request: &DeletePromptRequest) -> Response {
    match prompt_library::delete(store, &request.id) {
        Ok(()) => Response::empty("204 No Content"),
        Err(error) => Response::json_error("400 Bad Request", &error),
    }
}

async fn mutate(
    name: &'static str,
    write: impl FnOnce(&PreferencesStore) -> Response + Send + 'static,
) -> Response {
    let response =
        match crate::commands::run_blocking(name, move || Ok(write(&ambient_store()?))).await {
            Ok(response) => response,
            Err(error) => return Response::json_error("503 Service Unavailable", &error),
        };
    if response.status_code() < 300 {
        use crate::diagnostics::ipc::IpcEmitter;
        if let Some(app) = crate::http::app_handle() {
            let _ = app.emit_ipc("saved-prompts-changed", ());
        }
    }
    response
}

#[cfg(test)]
#[path = "prompts_tests.rs"]
mod tests;
