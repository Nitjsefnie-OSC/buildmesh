const VARIABLE: &str = "BUILDMESH_TOKEN_EXPERIMENTS";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Experiment {
    IsolatedBackground,
    CompanionSystemPrompt,
    CompanionCompactResults,
}

impl Experiment {
    fn name(self) -> &'static str {
        match self {
            Self::IsolatedBackground => "isolated-background",
            Self::CompanionSystemPrompt => "companion-system-prompt",
            Self::CompanionCompactResults => "companion-compact-results",
        }
    }

    pub(crate) fn enabled(self) -> bool {
        self.listed_in(&std::env::var(VARIABLE).unwrap_or_default())
    }

    fn listed_in(self, value: &str) -> bool {
        value.split(',').any(|entry| entry.trim() == self.name())
    }
}

#[cfg(test)]
#[path = "token_experiments_tests.rs"]
mod tests;
