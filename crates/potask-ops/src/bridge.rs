//! Dedicated mTLS protocol. These methods are not user or MCP operations.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const VERSION: u8 = 1;
pub const TRACKER: &[&str] = &[
    "pair.inspect",
    "pair.approve",
    "pair.revoke",
    "task.preview",
    "knowledge.assignment_check",
];
pub const KNOWLEDGE: &[&str] = &["links.list", "links.resolve", "links.handoff"];

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub version: u8,
    pub sender: String,
    pub recipient: String,
    pub request_id: String,
    pub project_id: String,
    pub space_id: String,
    pub op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    pub data: Value,
}

pub fn identifier(s: &str) -> bool {
    super::valid_id(s)
}

/// Keep the user's consent generation separate from the worker's lease generation.
pub fn assignment_check(data: &Value) -> bool {
    let id = |k: &str| data[k].as_str().is_some_and(identifier);
    let Some(fields) = data.as_object() else {
        return false;
    };
    ["binding_id", "task_id", "assignment_id", "agent_id"]
        .iter()
        .all(|k| id(k))
        && ["binding_generation", "generation", "task_revision"]
            .iter()
            .all(|k| data[*k].as_i64().is_some_and(|n| n > 0))
        && match data["mode"].as_str() {
            Some("prepare") => fields.len() == 10 && id("challenge_id") && id("attestation"),
            Some("review") => fields.len() == 9 && id("attempt_ref"),
            _ => false,
        }
}

impl Frame {
    pub fn valid_request(&self, receiver_ops: &[&str]) -> bool {
        self.version == VERSION
            && self.result.is_none()
            && self.data.is_object()
            && self.sender != self.recipient
            && [
                &self.sender,
                &self.recipient,
                &self.project_id,
                &self.space_id,
                &self.request_id,
            ]
            .into_iter()
            .all(|s| identifier(s))
            && (self.op == "capabilities" || receiver_ops.contains(&self.op.as_str()))
    }

    pub fn answer(mut self, result: &str, data: Value) -> Self {
        std::mem::swap(&mut self.sender, &mut self.recipient);
        self.result = Some(result.to_owned());
        self.data = data;
        self
    }

    pub fn matches(&self, req: &Self) -> bool {
        self.version == VERSION
            && self.result.is_some()
            && self.data.is_object()
            && self.sender == req.recipient
            && self.recipient == req.sender
            && self.op == req.op
            && self.request_id == req.request_id
            && self.project_id == req.project_id
            && self.space_id == req.space_id
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn contract_rejects_reentry_and_foreign_answers() {
        let wire: Value =
            serde_json::from_str(include_str!("../../../schemas/v1/knowledge-bridge.json"))
                .unwrap();
        assert_eq!(wire["version"], VERSION);
        for (role, methods, opposite) in [
            ("tracker", TRACKER, KNOWLEDGE),
            ("knowledge", KNOWLEDGE, TRACKER),
        ] {
            let examples: Vec<_> = wire["examples"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| row[0] == role)
                .collect();
            assert_eq!(
                examples.len(),
                methods.len() + 1 + usize::from(role == "tracker")
            );
            for name in methods.iter().copied().chain(["capabilities"]) {
                let row = examples.iter().find(|row| row[1] == name).unwrap();
                let raw = json!({"version":VERSION,"sender":"a","recipient":"b","request_id":"r","project_id":"p1","space_id":"s1","op":name,"data":row[2]});
                let mut req: Frame = serde_json::from_value(raw.clone()).unwrap();
                assert!(req.valid_request(methods));
                if name != "capabilities" {
                    assert!(!req.valid_request(opposite));
                }
                let mut reply = serde_json::from_value::<Frame>(raw)
                    .unwrap()
                    .answer("ok", row[3].clone());
                assert!(reply.matches(&req));
                assert!(!reply.valid_request(methods));
                reply.space_id = "s2".into();
                assert!(!reply.matches(&req));
                req.version = 2;
                assert!(!req.valid_request(methods));
            }
        }
    }

    #[test]
    fn assignment_checks_are_distinct_and_redacted() {
        let wire: Value =
            serde_json::from_str(include_str!("../../../schemas/v1/knowledge-bridge.json"))
                .unwrap();
        let rows: Vec<_> = wire["examples"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row[1] == "knowledge.assignment_check")
            .collect();
        assert_eq!(rows.len(), 2);
        for (row, mode, state) in [
            (rows[0], "prepare", "running"),
            (rows[1], "review", "submitted"),
        ] {
            let mut input = row[2].clone();
            assert!(assignment_check(&input));
            assert_eq!(input["mode"], mode);
            assert_eq!(
                row[3],
                json!({
                    "project_id":"p1","task_id":"t1","task_revision":5,
                    "assignment_id":"a1","generation":2,"agent_id":"worker1",
                    "status":state,"attempt_ref":"ref1"
                })
            );
            for key in [
                "generation",
                "binding_generation",
                "agent_id",
                "task_id",
                "task_revision",
                "assignment_id",
            ] {
                let mut missing = input.clone();
                missing.as_object_mut().unwrap().remove(key);
                assert!(!assignment_check(&missing));
            }
            input["user_id"] = json!("impostor");
            assert!(!assignment_check(&input));
        }
    }
}
