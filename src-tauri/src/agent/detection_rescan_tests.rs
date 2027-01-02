use super::*;
use crate::agent::provider::Platform;
use crate::agent::provider_menu::available_providers_from;
use crate::preferences::PreferencesStore;

struct Restore(DetectionSnapshot);

impl Drop for Restore {
    fn drop(&mut self) {
        restore_detection_state(&self.0);
    }
}

fn start() -> (Restore, tempfile::TempDir, PreferencesStore) {
    let restore = Restore(detection_snapshot());
    let folder = tempfile::tempdir().unwrap();
    let store = PreferencesStore::new(folder.path().to_path_buf());
    (restore, folder, store)
}

fn scan_of(files: &[&str]) -> Scan {
    let (executables, profiles) = installed_and_executable_profiles(
        &[PathBuf::from("/bin")],
        &[""],
        Some(Path::new("/home/me")),
        &|path| files.iter().any(|file| Path::new(file) == path),
    );
    Scan {
        executables: executables.into_iter().map(|p| p.id).collect(),
        profiles,
    }
}

fn offers(store: &PreferencesStore, harness: &str) -> bool {
    available_providers_from(store)
        .iter()
        .any(|row| row.harness_id == harness)
}

#[test]
fn a_cli_installed_while_the_app_runs_is_offered_after_a_rescan() {
    let (_restore, _folder, store) = start();
    rescan_in(&store, scan_of(&[]), Vec::new).unwrap();
    assert!(!offers(&store, "claude"));

    assert!(rescan_in(&store, scan_of(&["/bin/claude"]), Vec::new).unwrap());
    assert!(offers(&store, "claude"));

    assert!(!rescan_in(&store, scan_of(&["/bin/claude"]), Vec::new).unwrap());
    assert!(rescan_in(&store, scan_of(&[]), Vec::new).unwrap());
    assert!(!offers(&store, "claude"));
}

#[test]
fn a_command_found_after_its_config_folder_is_a_change() {
    let (_restore, _folder, store) = start();
    let folder = "/home/me/.claude";
    rescan_in(&store, scan_of(&[folder]), Vec::new).unwrap();
    assert!(rescan_in(&store, scan_of(&[folder, "/bin/claude"]), Vec::new).unwrap());

    let saved = store.load().unwrap().harness_profiles;
    let claude = saved.iter().find(|profile| profile.id == "claude").unwrap();
    assert_eq!(claude.executable.as_deref(), Some(Path::new("/bin/claude")));

    let mut in_wsl = claude.clone();
    in_wsl.id = "claude-wsl-1".into();
    in_wsl.runtime = Some(crate::models::EnvType::Wsl);
    let chosen = preferred_profiles(&[in_wsl, claude.clone()], Platform::Windows, None);
    let ids: Vec<_> = chosen.iter().map(|profile| profile.id.as_str()).collect();
    assert_eq!(ids, ["claude"]);
}

#[test]
fn a_rescan_keeps_the_versioned_harnesses_it_admits() {
    let (_restore, _folder, store) = start();
    let versioned = || {
        detect_profiles(&[PathBuf::from("/bin")], &[""], None, &|path| {
            path == Path::new("/bin/opencode2")
        })
    };
    assert!(rescan_in(&store, scan_of(&[]), versioned).unwrap());
    assert!(detection_snapshot().installed.contains("opencode2"));
    assert!(!rescan_in(&store, scan_of(&[]), versioned).unwrap());
}

#[test]
fn a_config_folder_without_its_command_is_not_offered() {
    let (_restore, _folder, store) = start();
    let folder = "/home/me/.claude";
    let launches = || {
        crate::preferences::launch_configurations::resolve(
            &store.load().unwrap(),
            "claude",
            &Default::default(),
        )
        .is_ok()
    };
    rescan_in(&store, scan_of(&[folder]), Vec::new).unwrap();
    assert!(!offers(&store, "claude"));
    assert!(!launches());

    rescan_in(&store, scan_of(&[folder, "/bin/claude"]), Vec::new).unwrap();
    assert!(offers(&store, "claude"));
    assert!(launches());

    rescan_in(&store, scan_of(&[folder]), Vec::new).unwrap();
    assert!(!offers(&store, "claude"));
}

#[test]
fn a_saved_command_outside_the_search_path_stays_offered_while_it_exists() {
    let (_restore, files, store) = start();
    let command = files.path().join("claude");
    std::fs::write(&command, "").unwrap();
    let mut scan = scan_of(&["/home/me/.claude"]);
    scan.profiles[0].executable = Some(command.clone());
    crate::preferences::resolver::merge_detected_profiles_in(&store, scan.profiles).unwrap();

    rescan_in(&store, scan_of(&["/home/me/.claude"]), Vec::new).unwrap();
    assert!(offers(&store, "claude"));

    std::fs::remove_file(&command).unwrap();
    assert!(rescan_in(&store, scan_of(&["/home/me/.claude"]), Vec::new).unwrap());
    assert!(!offers(&store, "claude"));
}

#[test]
fn a_windows_mirror_needs_the_command_and_a_wsl_profile_does_not() {
    let mut scan = scan_of(&["/home/me/.claude", "/bin/codex"]);
    let mirrors: Vec<_> = scan
        .profiles
        .iter()
        .flat_map(|p| {
            [
                runtime_profile(p, crate::models::EnvType::Windows),
                HarnessProfile {
                    id: format!("{}-wsl-64", p.id),
                    ..runtime_profile(p, crate::models::EnvType::Wsl)
                },
            ]
        })
        .collect();
    scan.profiles.extend(mirrors);
    let mut ready: Vec<_> = scan.ready_ids().into_iter().collect();
    ready.sort();
    assert_eq!(
        ready,
        ["claude-wsl-64", "codex", "codex-windows", "codex-wsl-64"]
    );
}

#[test]
fn without_a_chosen_default_a_ready_agent_is_used() {
    let (_restore, _folder, store) = start();
    let default = |files: &[&str]| {
        rescan_in(&store, scan_of(files), Vec::new).unwrap();
        crate::preferences::resolve_default_provider(None, None, None)
    };
    assert_eq!(default(&[]), "claude");
    assert_eq!(default(&["/home/me/.claude", "/bin/codex"]), "codex");
    assert_eq!(default(&["/bin/codex", "/bin/claude"]), "claude");
    assert_eq!(default(&["/bin/freebuff", "/bin/perch"]), "perch");
    assert_eq!(default(&["/bin/freebuff"]), "freebuff");

    observe_installations(HashSet::from(["codex-wsl-64".to_string()]));
    assert_eq!(default_harness(), "codex-wsl-64");
}
