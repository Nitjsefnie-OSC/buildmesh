use super::BackgroundUsage;

#[test]
fn a_result_event_splits_usage_by_billing_type() {
    let stdout = concat!(
        r#"{"type":"assistant","message":{"usage":{"input_tokens":99}}}"#,
        "\n",
        r#"{"type":"result","result":"COMPLETED","modelUsage":{"claude-x":{}},"usage":{"input_tokens":2,"output_tokens":8,"cache_read_input_tokens":649,"cache_creation_input_tokens":2489,"cache_creation":{"ephemeral_1h_input_tokens":2400,"ephemeral_5m_input_tokens":89}}}"#,
    );
    assert_eq!(
        BackgroundUsage::from_stdout(stdout),
        Some(BackgroundUsage {
            model: Some("claude-x".into()),
            input: 2,
            output: 8,
            cache_read: 649,
            cache_write_5m: 89,
            cache_write_1h: 2400,
        })
    );
}

#[test]
fn verbose_claude_output_is_one_array_with_the_same_answer_and_usage() {
    let result = r#"{"type":"result","is_error":false,"result":"COMPLETED","usage":{"input_tokens":2,"output_tokens":8}}"#;
    let verbose = format!(r#"[{{"type":"system","subtype":"init"}},{result}]"#);
    assert_eq!(
        super::super::decode_json_lines(
            &verbose,
            crate::agent::capabilities::BackgroundResultOutput::ResultJsonLines
        )
        .unwrap(),
        "COMPLETED"
    );
    assert!(BackgroundUsage::from_stdout(result).is_some());
    assert_eq!(
        BackgroundUsage::from_stdout(&verbose),
        BackgroundUsage::from_stdout(result)
    );
}

#[test]
fn output_without_usage_reports_nothing() {
    assert_eq!(BackgroundUsage::from_stdout("COMPLETED"), None);
    assert_eq!(
        BackgroundUsage::from_stdout(r#"{"type":"result","result":"x"}"#),
        None
    );
}
