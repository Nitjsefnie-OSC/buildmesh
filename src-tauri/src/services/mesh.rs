//! Mesh service — creation with path/name extraction logic

use crate::db;
use crate::git::branches::{comparable_folder, is_or_contains_any};
#[cfg(any(debug_assertions, feature = "dev-tools"))]
use crate::models::Mesh;

/// Error type for mesh service operations
#[derive(Debug)]
pub enum MeshError {
    Db(rusqlite::Error),
    InvalidLayout(String),
    Io(std::io::Error),
}

impl std::fmt::Display for MeshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MeshError::Db(e) => write!(f, "{}", e),
            MeshError::InvalidLayout(l) => {
                write!(f, "layout must be 'grid' or 'single', got '{}'", l)
            }
            MeshError::Io(e) => write!(f, "{}", e),
        }
    }
}

impl From<rusqlite::Error> for MeshError {
    fn from(e: rusqlite::Error) -> Self {
        MeshError::Db(e)
    }
}

impl From<std::io::Error> for MeshError {
    fn from(e: std::io::Error) -> Self {
        MeshError::Io(e)
    }
}

/// Extract a human-readable mesh name from a filesystem path.
/// Uses the last path segment as the name.
pub fn name_from_path(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| {
            let sep = if path.contains('\\') { '\\' } else { '/' };
            #[allow(clippy::manual_pattern_char_comparison)]
            let result = path.rsplit(|c| c == sep).next().unwrap_or(path).to_string();
            result
        })
}

pub(crate) fn release_worktrees_used_by(mesh_id: i64) -> Result<(), String> {
    let project = match db::get_mesh_by_id(mesh_id) {
        Ok(mesh) => [comparable_folder(&mesh.path)],
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    for cleanup in db::list_pending_worktree_removals().map_err(|e| e.to_string())? {
        let path = &cleanup.worktree_path;
        if is_or_contains_any(path, &project) {
            let dismissed = super::agent_node::dismiss_pending_worktree_removal(path);
            if let Some(error) = dismissed.failure(path) {
                return Err(error);
            }
        }
    }
    for (id, path) in db::list_warm_entries().map_err(|e| e.to_string())? {
        if is_or_contains_any(&path, &project) {
            db::delete_warm_worktree(id).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Create a test mesh in a temporary directory.
///
/// Fixture-only: the sole callers are the dev-gated `create_test_mesh`
/// command and the dev-gated fixtures, so a shipped build omits it.
#[cfg(any(debug_assertions, feature = "dev-tools"))]
pub fn create_test(name: &str) -> Result<Mesh, MeshError> {
    let temp_dir = std::env::temp_dir();
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let mesh_path = temp_dir.join(format!(
        "buildmesh_test_{}_{}",
        name.replace(' ', "_"),
        timestamp
    ));
    std::fs::create_dir_all(&mesh_path)?;
    match db::create_mesh(name, &mesh_path.to_string_lossy()) {
        Ok(mesh) => Ok(mesh),
        Err(error) => {
            // This function owns the directory even when persistence fails;
            // do not leave a half-created test mesh behind.
            let _ = std::fs::remove_dir_all(&mesh_path);
            Err(MeshError::Db(error))
        }
    }
}

/// Validate and update a mesh's layout preference.
pub fn update_layout(mesh_id: i64, layout: &str) -> Result<(), MeshError> {
    if layout != "grid" && layout != "single" {
        return Err(MeshError::InvalidLayout(layout.to_string()));
    }
    db::update_mesh_layout(mesh_id, layout)?;
    Ok(())
}
