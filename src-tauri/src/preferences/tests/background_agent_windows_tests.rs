use super::super::model::AppPreferences;
use super::with_store;

#[test]
fn an_older_preferences_file_keeps_agent_windows_on_the_user_desktop() {
    with_store(|store| {
        std::fs::write(store.profile_dir().join("preferences.json"), "{}").unwrap();
        assert!(!store.load().unwrap().background_agent_windows);
    });
}

#[test]
fn background_agent_windows_round_trips() {
    with_store(|store| {
        let prefs = AppPreferences {
            background_agent_windows: true,
            ..Default::default()
        };
        store.save(prefs).unwrap();
        assert!(store.load().unwrap().background_agent_windows);
    });
}
