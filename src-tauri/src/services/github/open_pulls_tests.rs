use super::*;

fn repo_of(path: &str) -> Result<Option<Repo>, String> {
    match path {
        "/api" => Ok(Some(("Octo".to_string(), "api".to_string()))),
        "/api-second-clone" => Ok(Some(("octo".to_string(), "API".to_string()))),
        "/web" => Ok(Some(("octo".to_string(), "web".to_string()))),
        "/not-on-github" => Ok(None),
        _ => Err("the folder is gone".to_string()),
    }
}

fn meshes(paths: &[&str]) -> Vec<(i64, String)> {
    paths
        .iter()
        .enumerate()
        .map(|(index, path)| (index as i64 + 1, path.to_string()))
        .collect()
}

#[test]
fn meshes_on_one_repository_share_one_read() {
    let (targets, unreadable) =
        repositories_of(&meshes(&["/api", "/web", "/api-second-clone"]), repo_of);
    let reads = AtomicUsize::new(0);

    let repos = read_repositories(targets, |_| {
        reads.fetch_add(1, Ordering::SeqCst);
        Ok(OpenPulls {
            items: Vec::new(),
            complete: true,
        })
    });

    assert!(unreadable.is_empty());
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert_eq!(repos[0].repo.as_deref(), Some("Octo/api"));
    assert_eq!(repos[0].mesh_ids, [1, 3]);
    assert_eq!(repos[1].mesh_ids, [2]);
}

#[test]
fn a_mesh_without_github_is_left_out_and_an_unreadable_one_is_reported() {
    let (targets, unreadable) =
        repositories_of(&meshes(&["/not-on-github", "/gone", "/web"]), repo_of);

    assert_eq!(targets.len(), 1);
    assert_eq!(unreadable.len(), 1);
    assert_eq!(unreadable[0].mesh_ids, [2]);
    assert_eq!(unreadable[0].error.as_deref(), Some("the folder is gone"));
}

#[test]
fn a_refused_repository_does_not_lose_the_others() {
    let (targets, _) = repositories_of(&meshes(&["/api", "/web"]), repo_of);

    let repos = read_repositories(targets, |(_, repo)| match repo.as_str() {
        "api" => Err("GitHub said no".to_string()),
        _ => Ok(OpenPulls {
            items: Vec::new(),
            complete: true,
        }),
    });

    assert_eq!(repos[0].error.as_deref(), Some("GitHub said no"));
    assert!(!repos[0].complete);
    assert!(repos[1].error.is_none() && repos[1].complete);
}

#[test]
fn results_keep_the_order_of_their_items() {
    let (release, released) = std::sync::mpsc::channel();
    let released = Mutex::new(released);
    let doubled = in_parallel(&[1, 2, 3], |item| {
        if *item == 1 {
            released
                .lock()
                .expect("receiver")
                .recv()
                .expect("a later item runs while the first waits");
        } else if *item == 3 {
            release.send(()).expect("the first item is waiting");
        }
        item * 2
    });
    assert_eq!(doubled, [2, 4, 6]);
}
