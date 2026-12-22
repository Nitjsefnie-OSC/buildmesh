use super::Experiment::*;

#[test]
fn experiments_are_off_until_named() {
    let all = [
        IsolatedBackground,
        CompanionSystemPrompt,
        CompanionCompactResults,
    ];
    for experiment in all {
        assert!(!experiment.listed_in(""));
        assert!(!experiment.listed_in("all"));
        assert!(experiment.listed_in(experiment.name()));
    }
    let two = "isolated-background, companion-compact-results";
    assert!(IsolatedBackground.listed_in(two));
    assert!(CompanionCompactResults.listed_in(two));
    assert!(!CompanionSystemPrompt.listed_in(two));
}
