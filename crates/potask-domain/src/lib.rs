//! Authorization and task workflow rules independent of transport and storage.

pub const ROLES: &[&str] = &["owner", "planner", "qa", "member", "viewer"];
pub const TASK_TYPES: &[&str] = &["epic", "story", "task", "bug", "subtask"];
pub const AGENT_OPERATIONS: &[&str] = &[
    "inbox.list",
    "task.context",
    "task.evidence",
    "change.list",
    "incident.list",
    "qa.get",
    "qa.assist",
    "qa.import_report",
    "assignment.list",
    "proposal.list",
    "assignment.claim",
    "assignment.renew",
    "assignment.submit",
    "knowledge.attest",
    "proposal.create",
    "task.search",
    "board.get",
    "sprint.list",
    "sprint.preview",
    "version.list",
    "filter.list",
    "task.list",
    "task.get",
    "task.history",
    "task.create",
    "task.update",
    "task.transition",
    "comment.add",
    "comment.update",
    "link.add",
    "link.remove",
    "member.list",
    "team.list",
];

pub fn may_use(op: &str, role: &str) -> bool {
    match op {
        "member.add" | "member.revoke" | "agent.create" | "agent.revoke" | "project.update" => {
            role == "owner"
        }
        "import.plan" | "import.apply" | "import.get" | "extension.list" | "extension.plan"
        | "extension.apply" | "extension.disable" | "extension.rollback" | "extension.token"
        | "connection.sync" => role == "owner",
        "suggestion.list" => ROLES.contains(&role),
        "suggestion.decide" => ROLES.contains(&role) && role != "viewer",
        "qa.verdict" => role == "qa",
        "qa.assist" | "release.overview" => ROLES.contains(&role),
        "qa.import_report" => matches!(role, "owner" | "planner" | "qa"),
        "release.approve" => matches!(role, "owner" | "planner"),
        "connection.list" | "task.evidence" | "change.list" | "incident.list" | "qa.get" => {
            ROLES.contains(&role)
        }
        "evidence.link" | "package.create" | "incident.resolve" | "qa.select" => {
            ROLES.contains(&role) && role != "viewer"
        }
        "team.create" | "sprint.start" | "sprint.close" | "sprint.create" | "version.create" => {
            matches!(role, "owner" | "planner")
        }
        "member.list" | "team.list" | "task.list" | "task.get" | "task.history"
        | "attachment.get" | "task.search" | "board.get" | "sprint.list" | "sprint.preview"
        | "version.list" | "filter.list" | "filter.create" | "filter.update" | "filter.delete"
        | "event.read" | "inbox.list" | "inbox.read" | "task.context" | "agent.list"
        | "assignment.list" | "proposal.list" => ROLES.contains(&role),
        "task.create" | "task.update" | "task.transition" | "comment.add" | "comment.update"
        | "link.add" | "link.remove" | "attachment.add" | "task.move" | "assignment.create"
        | "assignment.cancel" | "assignment.claim" | "assignment.renew" | "assignment.submit"
        | "knowledge.attest" | "proposal.create" | "proposal.decide" => {
            ROLES.contains(&role) && role != "viewer"
        }
        _ => false,
    }
}

pub fn valid_key(key: &str) -> bool {
    (2..=10).contains(&key.len())
        && key.as_bytes()[0].is_ascii_uppercase()
        && key
            .bytes()
            .all(|c| c.is_ascii_digit() || c.is_ascii_uppercase())
}

pub fn valid_parent(child: &str, parent: Option<&str>) -> bool {
    matches!(
        (child, parent),
        ("epic", None)
            | ("task" | "story" | "bug", None | Some("epic"))
            | ("subtask", Some("task" | "story" | "bug"))
    )
}

pub fn valid_transition(from: &str, to: &str, has_reason: bool) -> bool {
    match (from, to) {
        ("todo", "in_progress" | "in_review" | "done")
        | ("in_progress", "todo" | "in_review" | "done")
        | ("in_review", "in_progress" | "done") => true,
        ("done", "in_progress") => has_reason,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rules() {
        assert!(!valid_key("2A"));
        assert!(valid_key("ABC2"));
        assert!(!valid_key("ABC-2"));
        assert!(valid_transition("done", "in_progress", true));
        assert!(!valid_transition("done", "in_progress", false));
        assert!(!valid_transition("in_review", "todo", true));
        assert!(!valid_parent("subtask", Some("epic")));
        assert!(valid_parent("subtask", Some("story")));
        assert!(!may_use("task.update", "viewer"));
        assert!(!may_use("member.add", "planner"));
        assert!(!may_use("new.write", "owner"));
    }
}
