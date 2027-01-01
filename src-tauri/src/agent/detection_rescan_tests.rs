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
