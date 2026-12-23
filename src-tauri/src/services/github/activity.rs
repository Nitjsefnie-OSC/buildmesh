use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::StatusCode;
use serde::Deserialize;

use super::pagination::{DEFAULT_MAX_PAGES, DEFAULT_PER_PAGE};
use super::sync::{is_rate_limit_body, rest_failure, GitHubClient, GitHubError};

const ROLL_WINDOW_AFTER: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
struct RepoItemUser {
    login: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RepoItemPullRequest {
    pub merged_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RepoItem {
    pub number: i64,
    pub title: String,
    pub html_url: String,
    user: Option<RepoItemUser>,
    pub created_at: String,
    pub updated_at: String,
    pub closed_at: Option<String>,
    pub state_reason: Option<String>,
    pub draft: Option<bool>,
    pub pull_request: Option<RepoItemPullRequest>,
}

impl RepoItem {
    pub(crate) fn author(&self) -> &str {
        self.user.as_ref().map_or("", |user| user.login.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ActivityCursor {
    pub since: String,
    etag: Option<String>,
    seen: Vec<RepoItem>,
}

impl ActivityCursor {
    pub(crate) fn starting_at(at_ms: i64) -> Self {
        Self {
            since: github_time(at_ms),
            etag: None,
            seen: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RepoActivity {
    Unchanged,
    Changed {
        fresh: Vec<RepoItem>,
        next: ActivityCursor,
    },
    Unavailable,
}

fn github_time(at_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at_ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string()
}

fn window_after(since: &str, last: &str) -> String {
    if last > since {
        return last.to_string();
    }
    chrono::DateTime::parse_from_rfc3339(since).map_or_else(
        |_| last.to_string(),
        |at| github_time(at.timestamp_millis() + 1000),
    )
}

impl GitHubClient {
    pub(crate) fn repo_activity(
        &self,
        owner: &str,
        repo: &str,
        cursor: &ActivityCursor,
    ) -> Result<RepoActivity, GitHubError> {
        let mut since = cursor.since.clone();
        let mut fresh: Vec<RepoItem> = Vec::new();
        let mut seen = cursor.seen.clone();
        for page in 0..DEFAULT_MAX_PAGES {
            let mut request = self
                .client
                .get(self.rest_url(&format!(
                    "/repos/{owner}/{repo}/issues?state=all&sort=updated&direction=asc&per_page={DEFAULT_PER_PAGE}&since={since}"
                )))
                .header(AUTHORIZATION, format!("Bearer {}", self.token))
                .header(USER_AGENT, "buildmesh")
                .header(ACCEPT, "application/vnd.github+json");
            if let Some(etag) = cursor.etag.as_ref().filter(|_| page == 0) {
                request = request.header(IF_NONE_MATCH, etag);
            }
            let response = request.send()?;
            let status = response.status();
            if status == StatusCode::NOT_MODIFIED {
                return Ok(RepoActivity::Unchanged);
            }
            if !status.is_success() {
                let body = response.text().unwrap_or_default();
                let refused = matches!(
                    status,
                    StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::GONE
                );
                if refused && !is_rate_limit_body(&body) {
                    return Ok(RepoActivity::Unavailable);
                }
                return Err(rest_failure(status, body));
            }
            let etag = response
                .headers()
                .get(ETAG)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let items: Vec<RepoItem> = response.json()?;
            fresh.extend(items.iter().filter(|item| !seen.contains(item)).cloned());
            let last = items.last().map(|item| item.updated_at.clone());
            let count = items.len();
            seen = items;
            match last {
                Some(last) if count >= DEFAULT_PER_PAGE => since = window_after(&since, &last),
                Some(last) if count > ROLL_WINDOW_AFTER && last > since => {
                    since = last;
                    break;
                }
                _ => {
                    return Ok(RepoActivity::Changed {
                        fresh,
                        next: ActivityCursor { since, etag, seen },
                    });
                }
            }
        }
        Ok(RepoActivity::Changed {
            fresh,
            next: ActivityCursor {
                since,
                etag: None,
                seen,
            },
        })
    }
}

#[cfg(test)]
#[path = "activity_tests.rs"]
mod tests;
