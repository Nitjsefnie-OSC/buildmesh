use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use super::feeds::walk_all_pr_pages;
use super::repository::resolve_owner_repo;
use super::wire::{GitHubPullRequest, RepoOpenPulls};
use super::GitHubClient;
use crate::db;

const WORKERS: usize = 6;

type Repo = (String, String);

struct OpenPulls {
    items: Vec<GitHubPullRequest>,
    complete: bool,
}

struct Target {
    repo: Repo,
    mesh_ids: Vec<i64>,
}

pub(crate) fn open_pulls_by_repo_blocking(
    mesh_ids: Option<Vec<i64>>,
) -> Result<Vec<RepoOpenPulls>, String> {
    let meshes: Vec<(i64, String)> = db::list_meshes()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|mesh| mesh_ids.as_ref().is_none_or(|ids| ids.contains(&mesh.id)))
        .map(|mesh| (mesh.id, mesh.path))
        .collect();
    let (targets, unreadable) = repositories_of(&meshes, resolve_owner_repo);
    if targets.is_empty() {
        return Ok(unreadable);
    }
    let client = GitHubClient::new().map_err(|error| error.to_string())?;
    let mut repos = read_repositories(targets, |(owner, repo)| {
        walk_all_pr_pages(&client, owner, repo, "open")
            .map(|(items, completeness)| OpenPulls {
                items,
                complete: completeness.complete,
            })
            .map_err(|error| error.to_string())
    });
    repos.extend(unreadable);
    Ok(repos)
}

fn in_parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let done: Mutex<Vec<(usize, R)>> = Mutex::new(Vec::with_capacity(items.len()));
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(items.len()) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some(item) = items.get(index) else { break };
                let result = work(item);
                done.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push((index, result));
            });
        }
    });
    let mut done = done
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    done.sort_by_key(|(index, _)| *index);
    done.into_iter().map(|(_, result)| result).collect()
}

fn repositories_of(
    meshes: &[(i64, String)],
    resolve: impl Fn(&str) -> Result<Option<Repo>, String> + Sync,
) -> (Vec<Target>, Vec<RepoOpenPulls>) {
    let resolved = in_parallel(meshes, |(_, path)| resolve(path));
    let mut targets: Vec<Target> = Vec::new();
    let mut unreadable = Vec::new();
    for ((mesh_id, _), repo) in meshes.iter().zip(resolved) {
        match repo {
            Ok(None) => {}
            Ok(Some(repo)) => match targets.iter_mut().find(|target| {
                target.repo.0.eq_ignore_ascii_case(&repo.0)
                    && target.repo.1.eq_ignore_ascii_case(&repo.1)
            }) {
                Some(target) => target.mesh_ids.push(*mesh_id),
                None => targets.push(Target {
                    repo,
                    mesh_ids: vec![*mesh_id],
                }),
            },
            Err(error) => unreadable.push(RepoOpenPulls {
                repo: None,
                mesh_ids: vec![*mesh_id],
                items: Vec::new(),
                complete: false,
                error: Some(error),
            }),
        }
    }
    (targets, unreadable)
}

fn read_repositories(
    targets: Vec<Target>,
    read: impl Fn(&Repo) -> Result<OpenPulls, String> + Sync,
) -> Vec<RepoOpenPulls> {
    let results = in_parallel(&targets, |target| read(&target.repo));
    targets
        .into_iter()
        .zip(results)
        .map(|(target, result)| {
            let (items, complete, error) = match result {
                Ok(pulls) => (pulls.items, pulls.complete, None),
                Err(error) => (Vec::new(), false, Some(error)),
            };
            RepoOpenPulls {
                repo: Some(format!("{}/{}", target.repo.0, target.repo.1)),
                mesh_ids: target.mesh_ids,
                items,
                complete,
                error,
            }
        })
        .collect()
}

#[cfg(test)]
#[path = "open_pulls_tests.rs"]
mod tests;
