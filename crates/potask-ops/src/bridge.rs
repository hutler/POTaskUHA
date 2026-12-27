//! Dedicated mTLS protocol. These methods are not user or MCP operations.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const VERSION: u8 = 1;
pub const TRACKER: &[&str] = &[
    "pair.inspect",
    "pair.approve",
    "pair.revoke",
    "task.preview",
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
            assert_eq!(examples.len(), methods.len() + 1);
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
}
