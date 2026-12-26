//! What may pass between the webview and the agent host (PRD-01). Keychain messages carry keys, so
//! they stay in the shell, and nothing here logs a line (TDM-SEC-001).

use serde::Deserialize;
use serde_json::{json, Map, Value};

/// The request the shell sends to learn that the host is reading. Its response stays in the shell.
pub const READY_ID: &str = "tandem-shell-ready";

/// Where a line from the host goes.
#[derive(Debug, PartialEq)]
pub enum FromHost {
    /// A response or a push, to be passed on unchanged.
    Webview,
    /// The answer to the shell's own readiness request.
    Ready,
    /// A Keychain request, with the reply to write back to the host.
    Keychain(String),
    Drop,
}

#[derive(Deserialize)]
struct Envelope {
    kind: String,
    #[serde(default)]
    id: Value,
}

pub fn ready_request() -> String {
    json!({ "kind": "request", "id": READY_ID, "method": "projects.list" }).to_string()
}

/// The line to write to the host, if the webview may send it. It is written out again from what was
/// parsed, so the host reads exactly what was checked here.
pub fn from_webview(line: &str) -> Option<String> {
    let line = line.trim();
    if line.contains(['\n', '\r']) {
        return None;
    }
    let message: Map<String, Value> = serde_json::from_str(line).ok()?;
    let request = message.get("kind").and_then(Value::as_str) == Some("request");
    // A request with the shell's own id would have its response taken by the shell.
    let taken = message.get("id").and_then(Value::as_str) == Some(READY_ID);
    (request && !taken).then(|| Value::Object(message).to_string())
}

pub fn from_host(line: &str) -> FromHost {
    // An array would also fill the envelope, field by field.
    if !line.trim_start().starts_with('{') {
        return FromHost::Drop;
    }
    let Ok(Envelope { kind, id }) = serde_json::from_str(line) else {
        return FromHost::Drop;
    };
    match kind.as_str() {
        "response" if id == READY_ID => FromHost::Ready,
        "response" | "push" => FromHost::Webview,
        "keychain_request" => match id {
            Value::String(id) => FromHost::Keychain(keychain_reply(&id)),
            _ => FromHost::Drop,
        },
        _ => FromHost::Drop,
    }
}

// The Keychain bridge is not built yet.
fn keychain_reply(id: &str) -> String {
    json!({
        "kind": "keychain_response",
        "id": id,
        "ok": false,
        "error": { "code": "not_available", "message": "the Keychain is not available yet" },
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_requests_pass_from_the_webview() {
        let request = r#"{"kind":"request","id":1,"method":"projects.list","params":{}}"#;
        let passed = from_webview(&format!("{request}\n")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&passed).unwrap(),
            serde_json::from_str::<Value>(request).unwrap()
        );
        for line in [
            "",
            "not json",
            "[\"request\"]",
            r#"{"id":1}"#,
            r#"{"kind":"response","id":1,"result":null}"#,
            r#"{"kind":"push","type":"chat_changed"}"#,
            r#"{"kind":"keychain_response","id":"keychain-1","ok":true,"key":"x"}"#,
            r#"{"kind":"request","id":"tandem-shell-ready","method":"projects.list"}"#,
            "{\"kind\":\"request\",\n\"id\":1}",
        ] {
            assert_eq!(from_webview(line), None, "{line:?}");
        }
    }

    #[test]
    fn a_repeated_kind_reaches_the_host_only_as_checked() {
        let line = r#"{"kind":"keychain_response","kind":"request","id":1}"#;
        assert!(!from_webview(line).unwrap().contains("keychain_response"));
    }

    #[test]
    fn only_responses_and_pushes_pass_to_the_webview() {
        assert_eq!(
            from_host(r#"{"kind":"response","id":1,"result":[]}"#),
            FromHost::Webview
        );
        assert_eq!(
            from_host(r#"{"kind":"push","type":"chat_changed","chat":{}}"#),
            FromHost::Webview
        );
        for line in [
            "",
            "a stray print",
            "[\"push\"]",
            r#"{"kind":"request","id":1}"#,
            r#"{"kind":"keychain_response","id":"keychain-1","ok":true}"#,
            r#"{"kind":"keychain_request","kind":"push","id":"keychain-1"}"#,
            r#"{"kind":"push""#,
        ] {
            assert_eq!(from_host(line), FromHost::Drop, "{line:?}");
        }
    }

    // TDM-SEC-001: a Keychain request, which can carry a key, is answered in the shell.
    #[test]
    fn keychain_requests_are_answered_not_available() {
        let line = r#"{"kind":"keychain_request","id":"keychain-3","action":"set","key":"marker"}"#;
        let FromHost::Keychain(reply) = from_host(line) else {
            panic!("not handled as a Keychain request");
        };
        assert!(!reply.contains("marker"));
        let reply: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(reply["kind"], "keychain_response");
        assert_eq!(reply["id"], "keychain-3");
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"]["code"], "not_available");
    }

    #[test]
    fn the_readiness_answer_stays_in_the_shell() {
        let line = r#"{"kind":"response","id":"tandem-shell-ready","result":[]}"#;
        assert_eq!(from_host(line), FromHost::Ready);
    }
}
