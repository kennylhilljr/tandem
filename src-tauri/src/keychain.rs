//! Answers the host's Keychain requests (PRD-01). Requests and replies carry keys, so nothing here
//! logs one, and no type that holds a key derives Debug (TDM-SEC-001).

use std::sync::mpsc::{self, Sender};
use std::thread;

use security_framework::base::Error;
use security_framework::passwords::{
    delete_generic_password, generic_password, set_generic_password, PasswordOptions,
};
use serde_json::{json, Map, Value};

// The service name of every item Tandem stores.
const SERVICE: &str = "Tandem";

// Results of the Security framework, from SecBase.h.
const USER_CANCELED: i32 = -128;
const AUTH_FAILED: i32 = -25293;
const ITEM_NOT_FOUND: i32 = -25300;
const INTERACTION_NOT_ALLOWED: i32 = -25308;

/// The only accounts the host can reach. A store cannot be asked for any other item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Account {
    Claude,
    Codex,
}

impl Account {
    fn parse(name: &str) -> Option<Account> {
        [Account::Claude, Account::Codex]
            .into_iter()
            .find(|account| account.name() == name)
    }

    fn name(self) -> &'static str {
        match self {
            Account::Claude => "claude",
            Account::Codex => "codex",
        }
    }
}

/// Why a store failed. It has no free text, so it cannot carry a key.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Failure {
    Denied,
    Locked,
    Unavailable,
}

pub trait KeyStore: Send + 'static {
    /// `None` only when there is no key.
    fn get(&self, account: Account) -> Result<Option<String>, Failure>;
    /// Replaces any key already stored.
    fn set(&self, account: Account, key: &str) -> Result<(), Failure>;
    /// Does nothing if there is no key.
    fn remove(&self, account: Account) -> Result<(), Failure>;
}

/// The user's macOS Keychain. Never constructed by a test.
pub struct SystemKeychain;

impl KeyStore for SystemKeychain {
    fn get(&self, account: Account) -> Result<Option<String>, Failure> {
        let item = PasswordOptions::new_generic_password(SERVICE, account.name());
        match found(generic_password(item))? {
            Some(key) => String::from_utf8(key)
                .map(Some)
                .map_err(|_| Failure::Unavailable),
            None => Ok(None),
        }
    }

    fn set(&self, account: Account, key: &str) -> Result<(), Failure> {
        set_generic_password(SERVICE, account.name(), key.as_bytes())
            .map_err(|error| failure(error.code()))
    }

    fn remove(&self, account: Account) -> Result<(), Failure> {
        found(delete_generic_password(SERVICE, account.name())).map(|_| ())
    }
}

// A missing item is a normal, empty result.
fn found<T>(result: Result<T, Error>) -> Result<Option<T>, Failure> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
        Err(error) => Err(failure(error.code())),
    }
}

fn failure(code: i32) -> Failure {
    match code {
        USER_CANCELED | AUTH_FAILED => Failure::Denied,
        INTERACTION_NOT_ALLOWED => Failure::Locked,
        _ => Failure::Unavailable,
    }
}

struct Job {
    line: String,
    reply: Box<dyn FnOnce(String) + Send>,
}

/// Runs Keychain calls one at a time, in the order asked, on a thread of their own, because macOS
/// may hold a call until the user answers a prompt.
pub struct Bridge(Sender<Job>);

impl Bridge {
    pub fn new(store: impl KeyStore) -> Bridge {
        let (jobs, waiting) = mpsc::channel::<Job>();
        thread::spawn(move || {
            for Job { line, reply } in waiting {
                if let Some(answer) = answer(&store, &line) {
                    reply(answer);
                }
            }
        });
        Bridge(jobs)
    }

    /// Never blocks. `reply` gets the line to write to the host, on the Keychain thread.
    pub fn ask(&self, line: String, reply: impl FnOnce(String) + Send + 'static) {
        // Fails only if the thread has died. The host's own time limit then ends its wait.
        let _ = self.0.send(Job {
            line,
            reply: Box::new(reply),
        });
    }
}

// The reply to a request, or none if it has no id to reply to.
fn answer(store: &impl KeyStore, line: &str) -> Option<String> {
    let request: Map<String, Value> = serde_json::from_str(line).ok()?;
    let id = request.get("id")?.as_str()?;
    let mut reply = json!({ "kind": "keychain_response", "id": id });
    match perform(store, &request) {
        Ok(key) => {
            reply["ok"] = true.into();
            if let Some(key) = key {
                reply["key"] = key.into();
            }
        }
        Err((code, message)) => {
            reply["ok"] = false.into();
            reply["error"] = json!({ "code": code, "message": message });
        }
    }
    Some(reply.to_string())
}

// An error is a code and a fixed message, which never quote the request.
type Refusal = (&'static str, &'static str);

fn perform(store: &impl KeyStore, request: &Map<String, Value>) -> Result<Option<String>, Refusal> {
    let text = |name| request.get(name).and_then(Value::as_str);
    let account = text("provider")
        .and_then(Account::parse)
        .ok_or(("invalid_request", "that account is not allowed"))?;
    let done = match text("action") {
        Some("get") => store.get(account),
        Some("set") => {
            let key = text("key")
                .filter(|key| !key.is_empty())
                .ok_or(("invalid_request", "there is no key to store"))?;
            store.set(account, key).map(|()| None)
        }
        Some("delete") => store.remove(account).map(|()| None),
        _ => return Err(("invalid_request", "that action is not known")),
    };
    done.map_err(|failure| match failure {
        Failure::Denied => ("denied", "access to the Keychain was refused"),
        Failure::Locked => ("locked", "the Keychain is locked"),
        Failure::Unavailable => ("unavailable", "the Keychain could not be used"),
    })
}

/// A store in memory, for tests.
#[cfg(test)]
pub mod fake {
    use std::collections::HashMap;
    use std::sync::mpsc::Receiver;
    use std::sync::{Arc, Mutex};

    use super::{Account, Failure, KeyStore};

    #[derive(Clone, Default)]
    pub struct FakeKeyStore {
        pub items: Arc<Mutex<HashMap<Account, String>>>,
        pub failure: Option<Failure>,
        /// When set, each call waits for one message, as it would for the user at a prompt.
        pub prompt: Option<Arc<Mutex<Receiver<()>>>>,
    }

    impl FakeKeyStore {
        pub fn holding(account: Account, key: &str) -> FakeKeyStore {
            let store = FakeKeyStore::default();
            store.items.lock().unwrap().insert(account, key.into());
            store
        }

        fn call(&self) -> Result<(), Failure> {
            if let Some(prompt) = &self.prompt {
                let _ = prompt.lock().unwrap().recv();
            }
            self.failure.map_or(Ok(()), Err)
        }
    }

    impl KeyStore for FakeKeyStore {
        fn get(&self, account: Account) -> Result<Option<String>, Failure> {
            self.call()?;
            Ok(self.items.lock().unwrap().get(&account).cloned())
        }

        fn set(&self, account: Account, key: &str) -> Result<(), Failure> {
            self.call()?;
            self.items.lock().unwrap().insert(account, key.into());
            Ok(())
        }

        fn remove(&self, account: Account) -> Result<(), Failure> {
            self.call()?;
            self.items.lock().unwrap().remove(&account);
            Ok(())
        }
    }
}

// All of these use the fake store. None may construct SystemKeychain.
#[cfg(test)]
mod tests {
    use super::fake::FakeKeyStore;
    use super::*;

    const MARKER: &str = "marker-key-5150";

    fn ask(store: &FakeKeyStore, request: Value) -> Value {
        let mut request = request;
        request["kind"] = "keychain_request".into();
        request["id"] = "keychain-3".into();
        serde_json::from_str(&answer(store, &request.to_string()).unwrap()).unwrap()
    }

    fn done() -> Value {
        json!({ "kind": "keychain_response", "id": "keychain-3", "ok": true })
    }

    #[test]
    fn sets_gets_and_removes_a_key_per_account() {
        let store = FakeKeyStore::default();
        for (provider, key) in [("claude", "old"), ("claude", MARKER), ("codex", "other")] {
            let set = json!({ "action": "set", "provider": provider, "key": key });
            assert_eq!(ask(&store, set), done());
        }
        let get = json!({ "action": "get", "provider": "claude" });
        let mut with_key = done();
        with_key["key"] = MARKER.into();
        assert_eq!(ask(&store, get.clone()), with_key);

        let remove = json!({ "action": "delete", "provider": "claude" });
        assert_eq!(ask(&store, remove), done());
        assert_eq!(ask(&store, get), done());
        let left = store.items.lock().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[&Account::Codex], "other");
    }

    #[test]
    fn a_missing_item_is_an_empty_result() {
        let store = FakeKeyStore::default();
        for action in ["get", "delete"] {
            let request = json!({ "action": action, "provider": "codex" });
            assert_eq!(ask(&store, request), done(), "{action}");
        }
    }

    // TDM-SEC-001: the host cannot reach another Keychain item.
    #[test]
    fn refuses_any_other_account() {
        let store = FakeKeyStore::default();
        for provider in [
            json!("github"),
            json!("Claude"),
            json!("claude "),
            json!(""),
            json!(["claude"]),
            Value::Null,
        ] {
            for action in ["get", "set", "delete"] {
                let request = json!({ "action": action, "provider": provider, "key": MARKER });
                let reply = ask(&store, request);
                assert_eq!(reply["ok"], false, "{provider}");
                assert_eq!(reply["error"]["code"], "invalid_request", "{provider}");
                assert!(!reply.to_string().contains(MARKER));
            }
        }
        assert!(store.items.lock().unwrap().is_empty());
    }

    #[test]
    fn refuses_a_malformed_request() {
        let store = FakeKeyStore::default();
        for request in [
            json!({ "provider": "claude" }),
            json!({ "action": "list", "provider": "claude" }),
            json!({ "action": "set", "provider": "claude" }),
            json!({ "action": "set", "provider": "claude", "key": "" }),
            json!({ "action": "set", "provider": "claude", "key": 5 }),
        ] {
            let reply = ask(&store, request.clone());
            assert_eq!(reply["error"]["code"], "invalid_request", "{request}");
        }
        assert!(store.items.lock().unwrap().is_empty());
        assert_eq!(answer(&store, r#"{"action":"get","provider":"claude"}"#), None);
    }

    // TDM-SEC-001: a failure is an error, not an empty result, and does not carry the key.
    #[test]
    fn reports_a_failure_without_the_key() {
        for (failure, code) in [
            (Failure::Denied, "denied"),
            (Failure::Locked, "locked"),
            (Failure::Unavailable, "unavailable"),
        ] {
            let store = FakeKeyStore {
                failure: Some(failure),
                ..FakeKeyStore::holding(Account::Claude, MARKER)
            };
            for action in ["get", "set", "delete"] {
                let request = json!({ "action": action, "provider": "claude", "key": MARKER });
                let reply = ask(&store, request);
                assert_eq!(reply["ok"], false);
                assert_eq!(reply["error"]["code"], code);
                assert!(!reply.to_string().contains(MARKER));
            }
        }
    }

    #[test]
    fn tells_a_missing_item_from_a_failure() {
        let result = |code| found::<()>(Err(Error::from_code(code)));
        assert_eq!(result(ITEM_NOT_FOUND), Ok(None));
        assert_eq!(result(USER_CANCELED), Err(Failure::Denied));
        assert_eq!(result(AUTH_FAILED), Err(Failure::Denied));
        assert_eq!(result(INTERACTION_NOT_ALLOWED), Err(Failure::Locked));
        assert_eq!(result(-50), Err(Failure::Unavailable));
    }
}
