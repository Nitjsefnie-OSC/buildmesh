use super::*;

fn node(id: &str, kind: CircuitNodeKind) -> CircuitNode {
    CircuitNode {
        id: id.into(),
        kind,
    }
}

#[test]
fn validate_rejects_two_outcomes_from_one_step_into_one_node() {
    let g = CircuitGraph {
        version: CIRCUIT_GRAPH_VERSION,
        blueprint: None,
        nodes: vec![
            node("review", CircuitNodeKind::Manual),
            node("fix", CircuitNodeKind::Manual),
        ],
        edges: vec![
            CircuitEdge {
                from: "review".into(),
                to: "fix".into(),
                condition: EdgeCondition::OnOutcome(StepOutcome::Completed),
            },
            CircuitEdge {
                from: "review".into(),
                to: "fix".into(),
                condition: EdgeCondition::OnOutcome(StepOutcome::Working),
            },
        ],
    };
    let error = g.validate().unwrap_err();
    assert!(error.contains("can never start"), "{error}");
    assert!(error.contains("review -> fix"), "{error}");
}

fn verification_graph(root: CircuitNodeKind, verification: serde_json::Value) -> CircuitGraph {
    CircuitGraph {
        version: CIRCUIT_GRAPH_VERSION,
        blueprint: None,
        nodes: vec![
            node("t", root),
            node("verify", serde_json::from_value(verification).unwrap()),
        ],
        edges: vec![CircuitEdge {
            from: "t".into(),
            to: "verify".into(),
            condition: EdgeCondition::Always,
        }],
    }
}

#[test]
fn a_verification_time_limit_is_bounded_like_an_agent_step() {
    let graph = |seconds: u32| {
        verification_graph(
            CircuitNodeKind::Manual,
            serde_json::json!({"type": "deterministic_verification", "command": "check", "timeout_seconds": seconds}),
        )
    };
    assert_eq!(graph(MAX_STEP_TIMEOUT_SECONDS).validate(), Ok(()));
    let error = graph(MAX_STEP_TIMEOUT_SECONDS + 1).validate().unwrap_err();
    assert!(error.contains("'verify' timeout_seconds="), "{error}");
}

#[test]
fn a_verification_of_the_source_agent_needs_a_manual_trigger() {
    let graph = |root| {
        verification_graph(
            root,
            serde_json::json!({"type": "deterministic_verification", "command": "check", "target_node_id": "$source"}),
        )
    };
    assert_eq!(graph(CircuitNodeKind::Manual).validate(), Ok(()));
    let interval = CircuitNodeKind::Interval {
        interval_seconds: 600,
    };
    assert!(graph(interval).validate().is_err());
}

#[test]
fn a_verification_round_trips_with_and_without_its_newer_fields() {
    let saved: CircuitNodeKind = serde_json::from_value(serde_json::json!({
        "type": "deterministic_verification", "command": "cargo test",
    }))
    .unwrap();
    assert_eq!(
        saved,
        CircuitNodeKind::DeterministicVerification {
            command: "cargo test".into(),
            target_node_id: None,
            timeout_seconds: None,
        }
    );
    let configured = CircuitNodeKind::DeterministicVerification {
        command: "cargo test".into(),
        target_node_id: Some("implementer".into()),
        timeout_seconds: Some(600),
    };
    for kind in [saved, configured] {
        assert!(is_executable(&kind));
        let node = node("verify", kind);
        let json = serde_json::to_string(&node).unwrap();
        assert_eq!(serde_json::from_str::<CircuitNode>(&json).unwrap(), node);
    }
}
