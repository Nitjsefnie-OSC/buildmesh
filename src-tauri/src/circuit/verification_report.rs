use serde::{Deserialize, Serialize};

pub const DEFAULT_VERIFICATION_TIMEOUT_SECONDS: u32 = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "VerificationVerdict.ts")]
pub enum VerificationVerdict {
    Passed,
    Failed,
    CouldNotRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, export_to = "VerificationReport.ts")]
pub struct VerificationReport {
    pub step_id: String,
    pub attempt: i32,
    pub verdict: VerificationVerdict,
    pub command: String,
    pub reason: Option<String>,
    pub directory: Option<String>,
    pub commit: Option<String>,
    pub uncommitted_changes: Option<bool>,
    pub exit_code: Option<i32>,
    pub output_tail: String,
    pub output_truncated: bool,
}
