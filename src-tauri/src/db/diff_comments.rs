use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::mesh_room::{from_json, parse_enum, to_json};
use super::{read_conn, write_conn, SqlResult};
use crate::models::{CommentSide, CommentState, DiffComment};

#[cfg(test)]
#[path = "diff_comments_tests.rs"]
mod tests;

pub(crate) const DIFF_COMMENTS_DDL: &str = "
    CREATE TABLE IF NOT EXISTS diff_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        side TEXT NOT NULL,
        anchor TEXT NOT NULL,
        body TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'draft',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_diff_comments_node
        ON diff_comments(node_id);
";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineAnchor {
    pub start_line: usize,
    pub end_line: usize,
    pub quote: Vec<String>,
    pub before: Vec<String>,
    pub after: Vec<String>,
    pub repeated: bool,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredComment {
    pub id: i64,
    pub path: String,
    pub side: CommentSide,
    pub anchor: LineAnchor,
    pub body: String,
    pub state: CommentState,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn insert_diff_comment(
    node_id: i64,
    path: &str,
    side: CommentSide,
    anchor: &LineAnchor,
    body: &str,
) -> SqlResult<i64> {
    let db = write_conn();
    db.execute(
        "INSERT INTO diff_comments (node_id, path, side, anchor, body, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![
            node_id,
            path,
            side.as_str(),
            to_json(&Some(anchor))?,
            body,
            now_ms()
        ],
    )?;
    Ok(db.last_insert_rowid())
}

pub fn reply_to_diff_comment(id: i64, body: &str) -> SqlResult<bool> {
    let added = write_conn().execute(
        "INSERT INTO diff_comments (node_id, path, side, anchor, body, created_at, updated_at)
         SELECT node_id, path, side, anchor, ?2, ?3, ?3
         FROM diff_comments WHERE id = ?1 AND state = 'sent'",
        params![id, body, now_ms()],
    )?;
    Ok(added > 0)
}

pub fn list_diff_comments(node_id: i64) -> SqlResult<Vec<StoredComment>> {
    let db = read_conn()?;
    let mut rows = db.prepare(
        "SELECT id, path, side, anchor, body, state
         FROM diff_comments WHERE node_id = ?1 ORDER BY id",
    )?;
    let found = rows.query_map([node_id], |row| {
        let side: String = row.get(2)?;
        let state: String = row.get(5)?;
        Ok(StoredComment {
            id: row.get(0)?,
            path: row.get(1)?,
            side: parse_enum(2, &side, CommentSide::parse)?,
            anchor: from_json(3, row.get(3)?)?.ok_or(rusqlite::Error::InvalidQuery)?,
            body: row.get(4)?,
            state: parse_enum(5, &state, CommentState::parse)?,
        })
    })?;
    found.collect()
}

pub fn edit_diff_comment(id: i64, body: &str) -> SqlResult<bool> {
    let changed = write_conn().execute(
        "UPDATE diff_comments SET body = ?2, updated_at = ?3 WHERE id = ?1 AND state = 'draft'",
        params![id, body, now_ms()],
    )?;
    Ok(changed > 0)
}

pub fn delete_diff_comment(id: i64) -> SqlResult<bool> {
    let changed = write_conn().execute(
        "DELETE FROM diff_comments WHERE id = ?1 AND state = 'draft'",
        [id],
    )?;
    Ok(changed > 0)
}

pub fn move_diff_comment(id: i64, from: CommentState, to: CommentState) -> SqlResult<bool> {
    let changed = write_conn().execute(
        "UPDATE diff_comments SET state = ?3, updated_at = ?4 WHERE id = ?1 AND state = ?2",
        params![id, from.as_str(), to.as_str(), now_ms()],
    )?;
    Ok(changed > 0)
}

pub fn mark_drafts_sent(sent: &[DiffComment]) -> SqlResult<()> {
    let mut db = write_conn();
    let tx = db.transaction()?;
    for comment in sent {
        tx.execute(
            "UPDATE diff_comments SET state = 'sent', updated_at = ?3
             WHERE id = ?1 AND state = 'draft' AND body = ?2",
            params![comment.id, comment.body, now_ms()],
        )?;
    }
    tx.commit()
}
