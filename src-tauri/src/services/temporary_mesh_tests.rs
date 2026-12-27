use super::*;
use crate::agent::process::PROCESS_REGISTRY;

fn add_node(mesh: &Mesh) -> i64 {
    db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name: "n",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "terminal",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap()
    .id
}

fn delete(root: &Path, id: i64) -> Result<(), String> {
    discard_files_in(root, &db::get_mesh_by_id(id).unwrap(), Duration::ZERO)
}

#[test]
fn creates_an_isolated_repository_with_worktrees_off() {
    let _db = db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    git2::Repository::init(home.path()).unwrap();
    let root = home.path().join(ROOT_NAME);

    let first = create(&root).unwrap();
    let second = create(&root).unwrap();

    assert!(first.temporary && !first.use_worktree);
    assert_eq!(first.pre_spawn_pool_size, 0);
    assert_ne!(first.path, second.path);
    let repo = git2::Repository::discover(&first.path).unwrap();
    assert_eq!(
        repo.workdir().unwrap().canonicalize().unwrap(),
        Path::new(&first.path).canonicalize().unwrap(),
        "a dotfiles repository in the home folder must not own the temporary mesh"
    );
    assert!(
        !crate::git::health::compute_mesh_health(&repo, &first.base_ref)
            .unwrap()
            .is_drifted
    );
}

#[test]
fn discard_removes_nodes_and_folder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    std::fs::write(Path::new(&mesh.path).join("a.txt"), "x").unwrap();
    let node = add_node(&mesh);
    crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node);

    delete(root.path(), mesh.id).unwrap();

    assert!(
        !PROCESS_REGISTRY.is_alive(&node),
        "the agent must be stopped"
    );
    assert!(!Path::new(&mesh.path).exists());
    assert!(db::list_agent_nodes_by_mesh(mesh.id).unwrap().is_empty());
    delete(root.path(), mesh.id).expect("an already removed folder is not a failure");
}

#[test]
fn discard_refuses_a_folder_outside_the_managed_root() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let nested = root.path().join("a/b");
    std::fs::create_dir_all(&nested).unwrap();
    for path in [
        elsewhere.path().to_path_buf(),
        nested.clone(),
        root.path().to_path_buf(),
        root.path().join("a/.."),
    ] {
        let mesh = db::create_temporary_mesh("x", &path.to_string_lossy()).unwrap();
        delete(root.path(), mesh.id).unwrap_err();
        assert!(path.exists(), "{} must survive", path.display());
    }
}

#[test]
fn discard_refuses_when_another_mesh_lives_inside() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let inner = Path::new(&mesh.path).join("inner");
    std::fs::create_dir(&inner).unwrap();
    db::create_mesh("inner", &inner.to_string_lossy()).unwrap();

    assert!(delete(root.path(), mesh.id).unwrap_err().contains("inner"));
    assert!(inner.exists());
}

#[test]
fn discard_waits_for_a_starting_agent_and_touches_nothing_when_it_does_not_finish() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let node = add_node(&mesh);
    let starting = SpawnInFlightClaim::try_claim(node).unwrap();

    assert!(delete(root.path(), mesh.id)
        .unwrap_err()
        .contains("still starting"));
    assert!(Path::new(&mesh.path).exists());
    assert_eq!(db::list_agent_nodes_by_mesh(mesh.id).unwrap().len(), 1);

    drop(starting);
    delete(root.path(), mesh.id).unwrap();
    assert!(!Path::new(&mesh.path).exists());
}

#[test]
fn discard_proceeds_once_a_starting_agent_finishes() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let starting = SpawnInFlightClaim::try_claim(add_node(&mesh)).unwrap();

    std::thread::scope(|scope| {
        scope.spawn(move || drop(starting));
        discard_files_in(root.path(), &mesh, SPAWN_WAIT).unwrap();
    });

    assert!(!Path::new(&mesh.path).exists());
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_the_inner_mesh_is_spelled_through_a_symlink() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    std::fs::create_dir(Path::new(&mesh.path).join("inner")).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(&mesh.path, &alias).unwrap();
    db::create_mesh("inner", &alias.join("inner").to_string_lossy()).unwrap();

    assert!(delete(root.path(), mesh.id).unwrap_err().contains("inner"));
    assert!(Path::new(&mesh.path).join("inner").exists());
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_a_missing_inner_mesh_is_spelled_through_a_symlink() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(&mesh.path, &alias).unwrap();
    db::create_mesh("inner", &alias.join("missing").to_string_lossy()).unwrap();

    let answer = delete(root.path(), mesh.id);

    assert!(Path::new(&mesh.path).exists(), "{answer:?}");
    assert!(answer.unwrap_err().contains("\"inner\""));
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_the_inner_mesh_is_a_link_to_a_missing_subfolder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(Path::new(&mesh.path).join("missing"), &alias).unwrap();
    db::create_mesh("inner", &alias.to_string_lossy()).unwrap();

    let answer = delete(root.path(), mesh.id);

    assert!(Path::new(&mesh.path).exists(), "{answer:?}");
    assert!(answer.unwrap_err().contains("\"inner\""));
}

#[test]
fn deleting_a_kept_mesh_leaves_its_folder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    assert_eq!(db::keep_mesh(mesh.id).unwrap(), 1);

    crate::commands::mesh::delete_mesh_inner(mesh.id).unwrap();

    assert!(Path::new(&mesh.path).exists());
    assert!(db::get_mesh_by_id(mesh.id).is_err());
}

#[test]
fn a_failed_discard_keeps_the_mesh_for_a_retry() {
    let _db = db::test_support::isolated();
    let elsewhere = tempfile::tempdir().unwrap();
    let mesh = db::create_temporary_mesh("x", &elsewhere.path().to_string_lossy()).unwrap();

    crate::commands::mesh::delete_mesh_inner(mesh.id).unwrap_err();

    assert!(db::get_mesh_by_id(mesh.id).unwrap().temporary);
}

#[test]
fn a_temporary_mesh_never_takes_over_an_existing_mesh() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let kept = create(root.path()).unwrap();
    db::keep_mesh(kept.id).unwrap();
    std::fs::remove_dir_all(&kept.path).unwrap();

    assert!(db::create_temporary_mesh(&kept.name, &kept.path).is_err());

    let after = db::get_mesh_by_id(kept.id).unwrap();
    assert!(!after.temporary);
    assert_eq!(db::list_meshes().unwrap().len(), 1);
}
