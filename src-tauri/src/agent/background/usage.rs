use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct BackgroundUsage {
    pub model: Option<String>,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write_5m: u64,
    pub cache_write_1h: u64,
}

impl BackgroundUsage {
    pub(crate) fn from_result_event(event: &Value) -> Option<Self> {
        if event["type"] != "result" {
            return None;
        }
        let usage = event.get("usage").filter(|usage| usage.is_object())?;
        let count = |pointer: &str| usage.pointer(pointer).and_then(Value::as_u64).unwrap_or(0);
        let cache_write_1h = count("/cache_creation/ephemeral_1h_input_tokens");
        Some(Self {
            model: event["modelUsage"]
                .as_object()
                .filter(|models| models.len() == 1)
                .and_then(|models| models.keys().next().cloned()),
            input: count("/input_tokens"),
            output: count("/output_tokens"),
            cache_read: count("/cache_read_input_tokens"),
            cache_write_5m: count("/cache_creation_input_tokens").saturating_sub(cache_write_1h),
            cache_write_1h,
        })
    }

    pub(crate) fn from_stdout(stdout: &str) -> Option<Self> {
        super::output_events(stdout)
            .flatten()
            .filter_map(|event| Self::from_result_event(&event))
            .last()
    }

    pub(crate) fn log(&self, purpose: &str) {
        tracing::info!(
            purpose,
            model = self.model.as_deref().unwrap_or("unknown"),
            input = self.input,
            output = self.output,
            cache_read = self.cache_read,
            cache_write_5m = self.cache_write_5m,
            cache_write_1h = self.cache_write_1h,
            "background_usage"
        );
    }
}

#[cfg(test)]
#[path = "usage_tests.rs"]
mod tests;
