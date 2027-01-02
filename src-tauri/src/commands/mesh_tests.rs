//! Tests for the mesh command layer: the clone destination guard, git's
//! error-line extraction, and the end-to-end clone orchestration driven against
//! a local fixture repository.
//!
//! The clone tests install a private database for their own thread with
//! [`crate::db::test_support::isolated`], so they no longer serialise on a
//! module lock and no longer need `--test-threads=1` (issue #2048).

#[cfg(test)]
mod tests {
    use crate::commands::mesh::{
        can_cut_worktrees_blocking, clone_failure, clone_target_into_mesh, first_error_line,
        resolve_clone_destination, run_clone,
    };
    use crate::services::github::CloneTarget;

    /// Install this test's private database and hand back the guard the test
    /// body holds for its remaining statements.
    fn ensure_db() -> crate::db::test_support::IsolatedDbGuard {
        crate::db::test_support::isolated()
    }

    /// Run `git` through the shared no-prompt wrapper; true on success. Using the
    /// wrapper (rather than a bare spawn) also keeps the CI inline-spawn guard
    /// quiet and gives the fixture the same env production git runs under.
    fn run_git(dir: &std::path::Path, args: &[&str]) -> bool {
        crate::process_util::git_command()
            .args(args)
            .current_dir(dir)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    /// A local source repository with one commit on a `trunk` branch —
    /// deliberately *not* `main`, so the base-ref assertion below proves the ref
    /// is resolved from the clone rather than hardcoded to `origin/main`.
    fn fixture_source_repo(dir: &std::path::Path) {
        assert!(run_git(dir, &["init", "-q"]), "git init");
        assert!(
            run_git(dir, &["symbolic-ref", "HEAD", "refs/heads/trunk"]),
            "point HEAD at trunk"
        );
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        assert!(run_git(dir, &["add", "."]), "git add");
        assert!(
            run_git(
                dir,
                &[
                    "-c",
                    "user.email=test@buildmesh.local",
                    "-c",
                    "user.name=Buildmesh Test",
                    "commit",
                    "-q",
                    "-m",
                    "init",
                ],
            ),
            "git commit"
        );
    }

    #[test]
    fn resolve_clone_destination_rejects_a_missing_parent() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("nope");

        let err = resolve_clone_destination(&missing.to_string_lossy(), "buildmesh")
            .expect_err("a missing parent folder must be rejected");
        assert!(err.contains("does not exist"), "unexpected error: {err}");
    }

    #[test]
    fn resolve_clone_destination_rejects_an_occupied_destination() {
        let temp = tempfile::tempdir().unwrap();
        let dest = temp.path().join("buildmesh");
        std::fs::create_dir(&dest).unwrap();
        std::fs::write(dest.join("README.md"), "existing").unwrap();

        let err = resolve_clone_destination(&temp.path().to_string_lossy(), "buildmesh")
            .expect_err("a non-empty destination must be rejected");
        assert!(err.contains("already exists"), "unexpected error: {err}");
    }

    /// A regular *file* at the destination is not a directory, so `read_dir`
    /// fails — the guard must not read that failure as "empty" and wave the clone
    /// through into a guaranteed `git clone` error.
    #[test]
    fn resolve_clone_destination_rejects_a_file_at_the_destination() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("buildmesh"), "not a directory").unwrap();

        let err = resolve_clone_destination(&temp.path().to_string_lossy(), "buildmesh")
            .expect_err("an existing file must be rejected, not treated as an empty dir");
        assert!(
            err.contains("A file already exists"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn resolve_clone_destination_allows_a_fresh_or_empty_destination() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().to_string_lossy().to_string();

        let (fresh, existed) = resolve_clone_destination(&parent, "buildmesh").unwrap();
        assert_eq!(fresh, temp.path().join("buildmesh"));
        assert!(
            !existed,
            "a not-yet-created destination must report existed=false"
        );

        // git clones into a pre-existing *empty* directory, so that must pass too.
        std::fs::create_dir(&fresh).unwrap();
        let (same, existed) = resolve_clone_destination(&parent, "buildmesh").unwrap();
        assert_eq!(same, fresh);
        assert!(
            existed,
            "an empty pre-existing destination must report existed=true"
        );
    }

    #[test]
    fn first_error_line_prefers_gits_fatal_line_over_progress_chatter() {
        // The real shape of a failed `git clone`: progress chatter lands on
        // stderr before the fatal line, so the first line is the useless one.
        let stderr = "Cloning into 'buildmesh'...\n\
                      remote: Repository not found.\n\
                      fatal: repository 'https://github.com/owner/buildmesh.git/' not found\n";
        assert_eq!(
            first_error_line(stderr),
            Some("fatal: repository 'https://github.com/owner/buildmesh.git/' not found")
        );
    }

    #[test]
    fn first_error_line_prefers_an_error_line_else_the_last_line() {
        assert_eq!(
            first_error_line("Cloning into 'x'...\nerror: remote not found\nhelp: see docs\n"),
            Some("error: remote not found")
        );
        // No `fatal:`/`error:` marker — the last non-empty line beats the first.
        assert_eq!(
            first_error_line("Cloning into 'x'...\nwarning: retrying\n"),
            Some("warning: retrying")
        );
        assert_eq!(first_error_line(""), None);
        assert_eq!(first_error_line("  \n\n"), None);
    }

    #[test]
    fn a_clone_without_git_names_git_and_where_to_get_it() {
        let missing = crate::process_util::command_no_window("buildmesh-no-such-program");
        let err = run_clone(missing).expect_err("a missing program cannot clone");
        assert!(err.starts_with("Git was not found"), "{err}");
        assert!(err.contains("https://git-scm.com/downloads"), "{err}");

        for stub in [
            "xcode-select: note: No developer tools were found, requesting install.\n",
            "xcode-select: error: No developer tools were found and no install could be requested\n",
            "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)\n",
        ] {
            assert_eq!(clone_failure(stub), err, "{stub}");
        }
    }

    #[test]
    fn a_clone_that_needs_sign_in_keeps_gits_error_and_says_how_to_sign_in() {
        for (stderr, cause, next) in [
            (
                "Cloning into 'x'...\nfatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
                "fatal: could not read Username",
                "gh auth login",
            ),
            (
                "Cloning into 'x'...\nremote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/x.git/'\n",
                "fatal: Authentication failed",
                "gh auth login",
            ),
            (
                "Cloning into 'x'...\nfatal: Cannot prompt because user interactivity has been disabled.\nfatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
                "fatal: Cannot prompt",
                "gh auth login",
            ),
            (
                "Cloning into 'x'...\ngit@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
                "fatal: Could not read from remote repository.",
                "SSH key",
            ),
        ] {
            let err = clone_failure(stderr);
            let (first, hint) = err.split_once('\n').expect("a next step on its own line");
            assert!(
                first.starts_with(&format!("git clone failed: {cause}")),
                "{err}"
            );
            assert!(hint.contains(next), "{err}");
        }
    }

    #[test]
    fn other_clone_failures_keep_only_gits_error() {
        for (stderr, expected) in [
            (
                "Cloning into 'authentication failed'...\nfatal: unable to access 'https://github.com/o/x.git/': Could not resolve host: github.com\n",
                "git clone failed: fatal: unable to access 'https://github.com/o/x.git/': Could not resolve host: github.com",
            ),
            (
                "ssh: Could not resolve hostname github.com\nfatal: Could not read from remote repository.\n",
                "git clone failed: fatal: Could not read from remote repository.",
            ),
            ("", "git clone failed (git produced no diagnostic output)"),
        ] {
            assert_eq!(clone_failure(stderr), expected);
        }
    }

    /// Drives the whole orchestration for real — destination guard, `git clone`
    /// through the shared wrapper, default-branch resolution, the mesh row, and
    /// the colour/hook finisher — against a local fixture repository. Uses the
    /// [`clone_target_into_mesh`] seam because `parse_clone_input` (rightly) only
    /// admits github.com URLs, which no offline test can reach.
    #[test]
    fn clone_target_into_mesh_clones_locally_and_resolves_the_default_branch() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        fixture_source_repo(&source);

        let parent = temp.path().join("parent");
        std::fs::create_dir(&parent).unwrap();

        let target = CloneTarget {
            url: source.to_string_lossy().to_string(),
            repo: "fixture-repo".to_string(),
        };

        let mesh = clone_target_into_mesh(&target, &parent.to_string_lossy(), None)
            .expect("cloning a local fixture repository must succeed");

        assert_eq!(mesh.name, "fixture-repo");
        assert_eq!(
            std::path::PathBuf::from(&mesh.path),
            parent.join("fixture-repo")
        );
        // `trunk` is the source's default branch, so a hardcoded `origin/main`
        // would fail here.
        assert_eq!(mesh.base_ref, "origin/trunk");
        assert_eq!(
            crate::db::get_mesh_by_id(mesh.id).unwrap().base_ref,
            "origin/trunk"
        );
        assert!(
            parent.join("fixture-repo").join("README.md").exists(),
            "the cloned working tree should be on disk"
        );
    }

    /// The failure half of the same path: git's real diagnostic reaches the
    /// caller and the partial tree is cleared, so the obvious retry is not
    /// blocked by the collision guard.
    #[test]
    fn clone_target_into_mesh_reports_gits_error_and_leaves_no_partial_tree() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("parent");
        std::fs::create_dir(&parent).unwrap();
        let nowhere = temp.path().join("nowhere");

        let target = CloneTarget {
            url: nowhere.to_string_lossy().to_string(),
            repo: "ghost-repo".to_string(),
        };

        let err = clone_target_into_mesh(&target, &parent.to_string_lossy(), None)
            .expect_err("cloning a missing repository must fail");

        assert!(err.contains("git clone failed"), "unexpected error: {err}");
        assert!(
            !parent.join("ghost-repo").exists(),
            "a failed clone must not leave a partial tree behind"
        );
    }

    #[test]
    fn can_cut_worktrees_answers_what_creation_will_decide() {
        let temp = tempfile::tempdir().unwrap();

        let plain = temp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        assert!(
            !can_cut_worktrees_blocking(&plain.to_string_lossy()),
            "a folder outside any working tree cannot cut worktrees"
        );

        let missing = temp.path().join("missing");
        assert!(
            !can_cut_worktrees_blocking(&missing.to_string_lossy()),
            "a missing folder cannot cut worktrees"
        );

        let bare = temp.path().join("bare.git");
        std::fs::create_dir(&bare).unwrap();
        assert!(run_git(&bare, &["init", "-q", "--bare"]), "git init --bare");
        assert!(
            !can_cut_worktrees_blocking(&bare.to_string_lossy()),
            "a bare repository cannot cut worktrees"
        );

        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        fixture_source_repo(&repo);
        assert!(
            can_cut_worktrees_blocking(&repo.to_string_lossy()),
            "a working repository can cut worktrees"
        );
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&sub).unwrap();
        assert!(
            can_cut_worktrees_blocking(&sub.to_string_lossy()),
            "a subfolder of a working repository resolves to that repository"
        );
    }

    #[test]
    fn a_mesh_created_from_an_asked_folder_keeps_the_asked_answer() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        fixture_source_repo(&repo);
        let plain = temp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();

        for (path, asked) in [(&repo, true), (&plain, false)] {
            let path_str = path.to_string_lossy().to_string();
            assert_eq!(can_cut_worktrees_blocking(&path_str), asked);
            let mesh = crate::commands::mesh::create_mesh_blocking("asked", &path_str, None)
                .expect("creating a mesh over a readable folder must succeed");
            assert_eq!(
                mesh.use_worktree, asked,
                "the created row must carry the answer the dialog was given for {path_str}"
            );
        }
    }

    #[test]
    fn a_mesh_over_a_folder_without_a_repository_boots_with_worktrees_off() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-create-plain-folder");
        assert!(
            git2::Repository::discover(td.path()).is_err(),
            "fixture precondition: temp dir must not sit inside a git repository"
        );

        let mesh =
            crate::commands::mesh::create_mesh_blocking("plain", td.path().to_str().unwrap(), None)
                .expect("create mesh over a plain folder");

        assert!(
            !mesh.use_worktree,
            "a folder with no repository cannot back a Worktree Node"
        );
        assert_eq!(mesh.pre_spawn_pool_size, 0);
        assert!(!crate::db::get_mesh_by_id(mesh.id).unwrap().use_worktree);
    }

    #[test]
    fn a_mesh_over_a_repository_boots_with_worktrees_on() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-create-repo");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "repository\n")]);

        let mesh =
            crate::commands::mesh::create_mesh_blocking("repo", td.path().to_str().unwrap(), None)
                .expect("create mesh over a repository");

        assert!(mesh.use_worktree);
        assert_eq!(mesh.pre_spawn_pool_size, 1);
    }

    #[test]
    fn deleting_a_mesh_retires_every_cascaded_nodes_channel() {
        let _db = ensure_db();
        let (_, last) = crate::db::test_support::installed_node_id_range().unwrap();
        let node_ids: Vec<i64> = (last - 2..=last).collect();
        let mesh_id = {
            let mesh =
                crate::db::create_mesh("cascade", "C:/buildmesh-cascade").expect("create_mesh");
            let conn = crate::db::write_conn();
            for id in &node_ids {
                conn.execute(
                    "INSERT INTO agent_nodes (id, mesh_id, name, path, status) \
                     VALUES (?1, ?2, ?3, ?4, 'idle')",
                    (
                        id,
                        mesh.id,
                        format!("cascade-{id}"),
                        format!("C:/buildmesh-cascade/{id}"),
                    ),
                )
                .expect("seed node with an explicit id");
            }
            mesh.id
        };
        for id in &node_ids {
            crate::http::ws::ensure_pty_channel(*id);
            crate::http::ws::send_pty_output(*id, b"live");
        }
        assert!(
            node_ids
                .iter()
                .all(|id| !crate::http::ws::get_pty_history(*id).is_empty()),
            "every seeded node must start with a channel and history"
        );

        crate::commands::mesh::delete_mesh_inner(mesh_id).expect("mesh delete should succeed");

        for id in &node_ids {
            crate::http::ws::ensure_pty_channel(*id);
            crate::http::ws::send_pty_output(*id, b"after the delete");
            assert!(
                crate::http::ws::get_pty_history(*id).is_empty(),
                "a cascaded node must not keep a PTY channel after its mesh is gone"
            );
            assert!(
                matches!(
                    crate::http::ws::subscribe_pty(*id).try_recv(),
                    Err(tokio::sync::broadcast::error::TryRecvError::Closed)
                ),
                "a cascaded node must be fenced, not handed a fresh channel"
            );
        }
    }

    fn pool_worktree(mesh: &crate::models::Mesh, name: &str) -> std::path::PathBuf {
        let folder = std::path::Path::new(&mesh.path)
            .join(".worktrees")
            .join(name);
        let path = folder.to_string_lossy().to_string();
        crate::git::worktree::create_git_worktree(&mesh.path, &path, name, "detached", "HEAD")
            .expect("cut a pool worktree");
        crate::db::insert_warm_worktree(
            mesh.id,
            &path,
            name,
            None,
            crate::db::WarmWorktreeStatus::Available,
        )
        .expect("record the pool worktree");
        folder
    }

    #[test]
    fn deleting_a_mesh_keeps_the_pool_worktrees_that_another_project_uses() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-delete-pool");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "pooled\n")]);
        let owner = crate::db::create_mesh("owner", td.path().to_str().unwrap()).unwrap();
        let [opened, opened_inside, unused] =
            ["opened", "opened-inside", "unused"].map(|name| pool_worktree(&owner, name));
        for project in [opened.clone(), opened_inside.join("packages/app")] {
            std::fs::create_dir_all(&project).unwrap();
            let project = project.to_string_lossy();
            crate::db::create_mesh(&project, &project).unwrap();
        }
        for folder in [&opened, &opened_inside] {
            std::fs::write(folder.join("untracked.txt"), "untracked\n").unwrap();
        }

        crate::commands::mesh::delete_mesh_inner(owner.id).unwrap();

        for folder in [&opened, &opened_inside] {
            assert!(
                folder.join("untracked.txt").exists(),
                "{} was deleted",
                folder.display()
            );
        }
        assert!(!unused.exists(), "an unused pool worktree is still deleted");
    }

    #[test]
    fn a_worktree_stays_after_the_project_that_used_it_is_deleted() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-delete-release");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "text\n")]);
        let owner = crate::db::create_mesh("owner", td.path().to_str().unwrap()).unwrap();
        let pooled = pool_worktree(&owner, "pooled");
        let closed = td.path().join("closed");
        let closed_path = closed.to_string_lossy().to_string();
        crate::git::worktree::create_git_worktree(
            &owner.path,
            &closed_path,
            "closed",
            "detached",
            "HEAD",
        )
        .unwrap();
        crate::db::enqueue_worktree_removal_inner(&crate::db::write_conn(), &closed_path, "closed")
            .unwrap();

        for folder in [&pooled, &closed] {
            let path = folder.to_string_lossy();
            let project = crate::db::create_mesh(&path, &path).unwrap();
            crate::commands::mesh::delete_mesh_inner(project.id).unwrap();
        }
        crate::services::agent_node::process_pending_removals();
        crate::commands::mesh::delete_mesh_inner(owner.id).unwrap();

        assert!(closed.join("file.txt").exists(), "the cleanup deleted it");
        assert!(pooled.join("file.txt").exists(), "the pool deleted it");
    }

    #[test]
    fn a_project_is_not_deleted_while_its_half_moved_folder_cannot_be_moved_back() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-delete-half-moved");
        let path = td.path().join("closed").to_string_lossy().to_string();
        let staged = std::path::PathBuf::from(format!("{path}.removing"));
        std::fs::create_dir(&staged).unwrap();
        std::fs::write(staged.join("untracked.txt"), "untracked\n").unwrap();
        std::fs::create_dir(format!("{path}.removing-in-place")).unwrap();
        crate::db::enqueue_worktree_removal_inner(&crate::db::write_conn(), &path, "closed")
            .unwrap();
        let project = crate::db::create_mesh("project", &path).unwrap();

        let answer = crate::commands::mesh::delete_mesh_inner(project.id);

        assert!(staged.join("untracked.txt").exists());
        assert!(crate::db::get_mesh_by_id(project.id).is_ok());
        assert_eq!(
            crate::db::list_pending_worktree_removals().unwrap().len(),
            1
        );
        assert!(answer.unwrap_err().contains(&path));
    }

    fn delete_the_owner_of_a_pool_worktree_while(opened: bool, event: &str) {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-delete-meanwhile");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "pooled\n")]);
        let owner = crate::db::create_mesh("owner", td.path().to_str().unwrap()).unwrap();
        let pooled = pool_worktree(&owner, "pooled");
        if opened {
            crate::db::create_mesh("project", &pooled.to_string_lossy()).unwrap();
        }
        crate::db::write_conn()
            .execute_batch(&format!(
                "CREATE TRIGGER meanwhile AFTER DELETE ON warm_worktrees BEGIN {event}; END;"
            ))
            .unwrap();

        crate::commands::mesh::delete_mesh_inner(owner.id).unwrap();

        assert!(pooled.join("file.txt").exists());
        assert_eq!(crate::db::list_meshes().unwrap().is_empty(), opened);
    }

    #[test]
    fn deleting_a_mesh_keeps_the_pool_worktree_of_a_project_that_goes_meanwhile() {
        delete_the_owner_of_a_pool_worktree_while(
            true,
            "DELETE FROM meshes WHERE name = 'project'",
        );
    }

    #[test]
    fn deleting_a_mesh_keeps_the_pool_worktree_of_a_project_that_comes_meanwhile() {
        delete_the_owner_of_a_pool_worktree_while(
            false,
            "INSERT INTO meshes (name, path) VALUES ('project', OLD.path)",
        );
    }

    #[test]
    fn deleting_a_mesh_deletes_no_pool_worktree_when_the_projects_cannot_be_read() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-delete-unreadable");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "pooled\n")]);
        let owner = crate::db::create_mesh("owner", td.path().to_str().unwrap()).unwrap();
        let pooled = pool_worktree(&owner, "pooled");
        let other = crate::db::create_mesh("other", "C:/buildmesh-other").unwrap();
        crate::db::write_conn()
            .execute("UPDATE meshes SET path = x'00' WHERE id = ?1", [other.id])
            .unwrap();

        let answer = crate::commands::mesh::delete_mesh_inner(owner.id);

        assert!(pooled.join("file.txt").exists());
        assert!(answer.unwrap_err().contains("cannot read the project list"));
        assert!(crate::db::get_mesh_by_id(owner.id).is_ok());
    }
}
