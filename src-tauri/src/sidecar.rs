//! Runs the agent host as a child process and keeps it running (PRD-01). Nothing here depends on
//! Tauri. Unix only, as the app targets macOS.

use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::keychain::{Bridge, KeyStore};
use crate::relay::{self, FromHost};

/// The size at which the log is moved aside. At most one older file is kept.
pub const LOG_LIMIT: u64 = 1024 * 1024;

// How much may wait for a host that is slow to read, in bytes. The host refuses a line over 8 MB.
const REQUEST_LIMIT: usize = 16 * 1024 * 1024;
// Room on top of that for the shell's own lines, so that requests cannot crowd out Keychain replies.
const OWN_LIMIT: usize = REQUEST_LIMIT + 1024 * 1024;

const POLL: Duration = Duration::from_millis(20);
// How long the last output of a stopped host is waited for.
const DRAIN: Duration = Duration::from_millis(500);

/// How to start the host.
pub struct Spec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// The child's PATH.
    pub path: OsString,
    pub log: PathBuf,
}

pub struct Timing {
    /// The delay before the first restart. It doubles with each failure in the window.
    pub first_delay: Duration,
    pub window: Duration,
    /// This many failures within the window stop the restarts.
    pub max_failures: usize,
    /// How long the host has to exit after its stdin closes.
    pub grace: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            first_delay: Duration::from_millis(500),
            window: Duration::from_secs(60),
            max_failures: 5,
            grace: Duration::from_secs(6),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Status {
    Starting,
    Ready,
    Failed { message: String },
}

pub enum Event {
    /// A response or a push for the webview.
    Message(String),
    Status(Status),
}

type OnEvent = Box<dyn Fn(Event) + Send + Sync>;

/// Lines waiting to be written to one host. Dropping it closes the host's stdin.
struct Input {
    lines: Sender<String>,
    // Bytes not yet written, the line being written included.
    waiting: Arc<AtomicUsize>,
}

impl Input {
    fn new() -> (Input, Receiver<String>, Arc<AtomicUsize>) {
        let (lines, receiver) = mpsc::channel();
        let waiting = Arc::new(AtomicUsize::new(0));
        let input = Input {
            lines,
            waiting: waiting.clone(),
        };
        (input, receiver, waiting)
    }

    // Never blocks. Called by one thread at a time, so the limit holds.
    fn queue(&self, line: String, limit: usize) -> Result<(), &'static str> {
        let size = line.len();
        if size > limit {
            return Err("the request is too large");
        }
        if self.waiting.load(Ordering::SeqCst) + size > limit {
            return Err("the agent host is busy");
        }
        self.waiting.fetch_add(size, Ordering::SeqCst);
        self.lines
            .send(line)
            .map_err(|_| "the agent host is not running")
    }
}

struct State {
    status: Status,
    // Whether any status was reported yet. Until then even an unchanged one is.
    reported: bool,
    input: Option<Input>,
    // Counts the starts, so that late output of an earlier host is dropped.
    run: u64,
    stopping: bool,
    stopped: bool,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    // Held while a status is set and reported, so that reports arrive in order.
    reporting: Mutex<()>,
    keychain: Bridge,
    on_event: OnEvent,
}

pub struct Sidecar(Arc<Shared>);

impl Sidecar {
    /// Starts the host and supervises it on a thread. An `Err` spec is reported as a failure.
    /// The host's Keychain requests are answered from `store`. `on_event` must not call back into
    /// the sidecar.
    pub fn start(
        spec: Result<Spec, String>,
        timing: Timing,
        store: impl KeyStore,
        on_event: impl Fn(Event) + Send + Sync + 'static,
    ) -> Sidecar {
        let shared = Arc::new(Shared::new(store, Box::new(on_event)));
        let supervised = shared.clone();
        thread::spawn(move || {
            match spec {
                Ok(spec) => supervise(&supervised, &spec, &timing),
                Err(message) => supervised.report(None, Status::Failed { message }),
            }
            supervised.lock().stopped = true;
            supervised.changed.notify_all();
        });
        Sidecar(shared)
    }

    pub fn status(&self) -> Status {
        self.0.lock().status.clone()
    }

    /// Passes a request from the webview to the host. Anything else is dropped.
    pub fn send(&self, line: &str) -> Result<(), &'static str> {
        let line = relay::from_webview(line).ok_or("only a request can be sent to the host")?;
        let state = self.0.lock();
        let input = state.input.as_ref().ok_or("the agent host is not running")?;
        input.queue(line, REQUEST_LIMIT)
    }

    /// Closes the host's stdin, kills it if it does not exit in time, and waits until it is gone.
    pub fn shutdown(&self) {
        let mut state = self.0.lock();
        state.stopping = true;
        state.input = None;
        self.0.changed.notify_all();
        while !state.stopped {
            state = self.0.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl Shared {
    fn new(store: impl KeyStore, on_event: OnEvent) -> Shared {
        Shared {
            state: Mutex::new(State {
                status: Status::Starting,
                reported: false,
                input: None,
                run: 0,
                stopping: false,
                stopped: false,
            }),
            changed: Condvar::new(),
            reporting: Mutex::new(()),
            keychain: Bridge::new(store),
            on_event,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    // With a run, the status is set only while that host is the running one.
    fn report(&self, run: Option<u64>, status: Status) {
        let _order = self.reporting.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut state = self.lock();
            let stale = run.is_some_and(|run| run != state.run || state.input.is_none());
            let repeated = state.reported && state.status == status;
            if stale || state.stopping || repeated {
                return;
            }
            state.reported = true;
            state.status = status.clone();
        }
        (self.on_event)(Event::Status(status));
    }

    fn receive(self: &Arc<Self>, run: u64, line: String) {
        if self.lock().run != run {
            return;
        }
        match relay::from_host(&line) {
            FromHost::Webview => (self.on_event)(Event::Message(line)),
            FromHost::Ready => self.report(Some(run), Status::Ready),
            FromHost::Keychain => {
                let shared = self.clone();
                self.keychain.ask(line, move |reply| {
                    let state = shared.lock();
                    // A host that has gone needs no reply. A later one uses the same ids, so it must
                    // not get this one.
                    if state.run != run {
                        return;
                    }
                    if let Some(input) = &state.input {
                        // A host that does not read loses it, and its own time limit ends the wait.
                        let _ = input.queue(reply, OWN_LIMIT);
                    }
                });
            }
            FromHost::Drop => {}
        }
    }
}

fn supervise(shared: &Arc<Shared>, spec: &Spec, timing: &Timing) {
    let log = Arc::new(Mutex::new(Log::new(spec.log.clone(), LOG_LIMIT)));
    let mut failures: Vec<Instant> = Vec::new();
    loop {
        if shared.lock().stopping {
            return;
        }
        shared.report(None, Status::Starting);
        let ended = run_once(shared, spec, timing, &log);
        {
            let mut state = shared.lock();
            state.input = None;
            if state.stopping {
                return;
            }
        }
        // Any end that was not asked for is a failure, also with exit code 0.
        let reason = match ended {
            Ok(status) => format!("it ended with {status}"),
            Err(error) => format!("it could not be run: {error}"),
        };
        write_log(&log, format!("shell: the host stopped, {reason}\n").as_bytes());

        let now = Instant::now();
        failures.retain(|at| now.duration_since(*at) < timing.window);
        failures.push(now);
        if failures.len() >= timing.max_failures {
            let message = format!(
                "The agent host stopped {} times within a minute and was not started again ({reason}). \
                 Details are in {}. Quit and reopen Tandem to try again.",
                failures.len(),
                spec.log.display()
            );
            shared.report(None, Status::Failed { message });
            return;
        }
        shared.report(None, Status::Starting);
        let delay = delay(timing.first_delay, failures.len());
        let state = shared.lock();
        let _ = shared
            .changed
            .wait_timeout_while(state, delay, |state| !state.stopping);
    }
}

fn delay(first: Duration, failures: usize) -> Duration {
    first * 2u32.saturating_pow(failures.saturating_sub(1) as u32)
}

// Starts the host and returns once it and its process group are gone.
fn run_once(
    shared: &Arc<Shared>,
    spec: &Spec,
    timing: &Timing,
    log: &Arc<Mutex<Log>>,
) -> io::Result<ExitStatus> {
    let mut child = Command::new(&spec.program)
        .args(&spec.args)
        .env("PATH", &spec.path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A group of its own, so that what the host started can be stopped with it.
        .process_group(0)
        .spawn()?;

    let (input, lines, waiting) = Input::new();
    let _ = input.queue(relay::ready_request(), OWN_LIMIT);
    let run = {
        let mut state = shared.lock();
        state.run += 1;
        if state.stopping {
            // Quitting has begun, so stdin is closed at once.
            drop(input);
        } else {
            state.input = Some(input);
        }
        state.run
    };

    let (done, drained) = mpsc::channel::<()>();
    if let Some(stdin) = child.stdin.take() {
        thread::spawn(move || write_lines(stdin, lines, &waiting));
    }
    if let Some(stdout) = child.stdout.take() {
        let (shared, done) = (shared.clone(), done.clone());
        thread::spawn(move || {
            read_lines(stdout, |line| shared.receive(run, line));
            drop(done);
        });
    }
    if let Some(mut stderr) = child.stderr.take() {
        let log = log.clone();
        thread::spawn(move || {
            let mut chunk = [0; 4096];
            while let Ok(read @ 1..) = stderr.read(&mut chunk) {
                write_log(&log, &chunk[..read]);
            }
            drop(done);
        });
    }

    let ended = wait(shared, &mut child, timing.grace);
    // Both readers have ended when the channel closes. A process that left the group can hold a pipe
    // open, so this does not wait for ever.
    let _ = drained.recv_timeout(DRAIN);
    ended
}

// Waits for the child to exit. Once quitting has begun it has `grace` to do so.
fn wait(shared: &Shared, child: &mut Child, grace: Duration) -> io::Result<ExitStatus> {
    let mut deadline = None;
    loop {
        if let Some(status) = child.try_wait()? {
            kill_group(child.id());
            return Ok(status);
        }
        if shared.lock().stopping {
            let deadline = *deadline.get_or_insert_with(|| Instant::now() + grace);
            if Instant::now() >= deadline {
                kill_group(child.id());
                // In case the group could not be signalled.
                let _ = child.kill();
                return child.wait();
            }
        }
        thread::sleep(POLL);
    }
}

fn kill_group(leader: u32) {
    // It fails when nothing is left in the group, which is the usual case.
    let _ = Command::new("/bin/kill")
        .args(["-s", "KILL", "--", &format!("-{leader}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn write_lines(mut stdin: impl Write, lines: Receiver<String>, waiting: &AtomicUsize) {
    for mut line in lines {
        let size = line.len();
        line.push('\n');
        if stdin.write_all(line.as_bytes()).is_err() {
            return;
        }
        waiting.fetch_sub(size, Ordering::SeqCst);
    }
}

fn read_lines(stdout: impl Read, mut each: impl FnMut(String)) {
    for line in BufReader::new(stdout).split(b'\n') {
        let Ok(line) = line else { return };
        if let Ok(line) = String::from_utf8(line) {
            each(line);
        }
    }
}

fn write_log(log: &Mutex<Log>, bytes: &[u8]) {
    // A log that cannot be written must not stop the host's stderr from being read.
    let _ = log.lock().unwrap_or_else(|e| e.into_inner()).write(bytes);
}

/// An appended file that is moved to `<name>.1` before it would pass its limit.
struct Log {
    path: PathBuf,
    limit: u64,
    file: Option<File>,
}

impl Log {
    fn new(path: PathBuf, limit: u64) -> Log {
        Log {
            path,
            limit,
            file: None,
        }
    }

    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let bytes = &bytes[bytes.len().saturating_sub(self.limit as usize)..];
        let mut file = match self.file.take() {
            Some(file) => file,
            None => self.open()?,
        };
        if file.metadata()?.len() + bytes.len() as u64 > self.limit {
            let mut old = self.path.clone().into_os_string();
            old.push(".1");
            fs::rename(&self.path, old)?;
            file = self.open()?;
        }
        file.write_all(bytes)?;
        self.file = Some(file);
        Ok(())
    }

    fn open(&self) -> io::Result<File> {
        if let Some(folder) = self.path.parent() {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(folder)?;
        }
        OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.path)
    }
}

/// The first Node found: TANDEM_NODE, then the usual places, then PATH.
pub fn find_node(
    chosen: Option<&OsStr>,
    usual: &[&str],
    path: Option<&OsStr>,
) -> Result<PathBuf, String> {
    let chosen = chosen.filter(|value| !value.is_empty()).map(PathBuf::from);
    let searched = path.into_iter().flat_map(std::env::split_paths);
    chosen
        .into_iter()
        .chain(usual.iter().map(PathBuf::from))
        .chain(
            searched
                .filter(|folder| folder.is_absolute())
                .map(|f| f.join("node")),
        )
        .find(|node| is_program(node))
        .ok_or_else(|| {
            "Node was not found. Install Node 22.13 or later, or set TANDEM_NODE to its path, \
             then reopen Tandem."
                .to_string()
        })
}

fn is_program(path: &Path) -> bool {
    fs::metadata(path)
        .is_ok_and(|found| found.is_file() && found.permissions().mode() & 0o111 != 0)
}

/// PATH with the places added that an app opened from Finder does not have.
pub fn child_path(path: Option<&OsStr>, home: &Path) -> OsString {
    let mut folders: Vec<PathBuf> = path.into_iter().flat_map(std::env::split_paths).collect();
    for folder in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
    ] {
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    // Fails only for a folder with a colon in its name, which PATH cannot hold.
    std::env::join_paths(folders).unwrap_or_else(|_| path.unwrap_or_default().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::fake::FakeKeyStore;
    use crate::keychain::{Account, Failure};

    const READY: &str = r#"echo '{"kind":"response","id":"tandem-shell-ready","result":[]}'"#;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Folder {
            static COUNT: AtomicUsize = AtomicUsize::new(0);
            let name = format!(
                "tandem-sidecar-{}-{}",
                std::process::id(),
                COUNT.fetch_add(1, Ordering::SeqCst)
            );
            let path = std::env::temp_dir().join(name);
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Folder(path)
        }

        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.0.join(name)).unwrap_or_default()
        }

        fn program(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct Run {
        sidecar: Sidecar,
        events: Receiver<Event>,
        folder: Folder,
    }

    // Runs `script` with /bin/sh, which finds the folder as $1.
    fn script_spec(script: &str, folder: &Folder) -> Spec {
        Spec {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                script.into(),
                "host".into(),
                folder.0.clone().into(),
            ],
            path: "/usr/bin:/bin".into(),
            log: folder.0.join("data/host.log"),
        }
    }

    fn start(script: &str, timing: Timing) -> Run {
        start_with(FakeKeyStore::default(), script, timing)
    }

    fn start_with(store: FakeKeyStore, script: &str, timing: Timing) -> Run {
        let folder = Folder::new();
        let spec = script_spec(script, &folder);
        let (sender, events) = mpsc::channel();
        let sidecar = Sidecar::start(Ok(spec), timing, store, move |event| {
            let _ = sender.send(event);
        });
        Run {
            sidecar,
            events,
            folder,
        }
    }

    fn quick() -> Timing {
        Timing {
            first_delay: Duration::from_millis(10),
            grace: Duration::from_millis(300),
            ..Timing::default()
        }
    }

    impl Run {
        fn next(&self) -> Event {
            self.events
                .recv_timeout(Duration::from_secs(10))
                .expect("no event")
        }

        fn wait_for(&self, wanted: impl Fn(&Status) -> bool) -> Status {
            loop {
                if let Event::Status(status) = self.next() {
                    if wanted(&status) {
                        return status;
                    }
                }
            }
        }

        fn message(&self) -> String {
            loop {
                if let Event::Message(line) = self.next() {
                    return line;
                }
            }
        }
    }

    fn eventually(check: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !check() {
            assert!(Instant::now() < end, "it did not happen");
            thread::sleep(POLL);
        }
    }

    fn alive(pid: &str) -> bool {
        Command::new("/bin/kill")
            .args(["-s", "0", pid.trim()])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    #[test]
    fn starts_the_host_and_is_ready_once_it_answers() {
        let run = start(
            &format!("read probe; echo \"$probe\" > \"$1/probe\"; {READY}; cat >/dev/null"),
            quick(),
        );
        run.wait_for(|status| *status == Status::Ready);
        assert_eq!(run.sidecar.status(), Status::Ready);
        assert!(run.folder.read("probe").contains("projects.list"));
        run.sidecar.shutdown();
    }

    #[test]
    fn reports_starting_first_and_once() {
        let slow = start(&format!("read probe; {READY}; cat >/dev/null"), quick());
        let Event::Status(first) = slow.next() else {
            panic!("no status");
        };
        assert_eq!(first, Status::Starting);
        slow.sidecar.shutdown();

        let failing = start("exit 1", quick());
        let seen = std::cell::RefCell::new(Vec::new());
        failing.wait_for(|status| {
            seen.borrow_mut().push(status.clone());
            matches!(status, Status::Failed { .. })
        });
        assert_eq!(seen.borrow().len(), 2);
        assert_eq!(seen.borrow()[0], Status::Starting);
        failing.sidecar.shutdown();
    }

    #[test]
    fn relays_requests_and_answers() {
        let run = start(
            &format!(
                "read probe; {READY}; read line; echo \"$line\" > \"$1/got\"; \
                 echo '{{\"kind\":\"response\",\"id\":7,\"result\":null}}'; cat >/dev/null"
            ),
            quick(),
        );
        run.wait_for(|status| *status == Status::Ready);
        run.sidecar
            .send(r#"{"kind":"request","id":7,"method":"projects.list"}"#)
            .unwrap();
        assert_eq!(run.message(), r#"{"kind":"response","id":7,"result":null}"#);
        assert!(run.folder.read("got").contains(r#""id":7"#));
        run.sidecar.shutdown();
    }

    // TDM-SEC-001: Keychain messages never reach the webview, and it cannot send one.
    #[test]
    fn filters_both_directions_and_answers_the_keychain() {
        let run = start(
            &format!(
                "read probe; \
                 echo '{{\"kind\":\"keychain_request\",\"id\":\"keychain-1\",\"action\":\"get\",\"provider\":\"claude\"}}'; \
                 read reply; echo \"$reply\" > \"$1/reply\"; \
                 echo 'a stray print'; echo '{{\"kind\":\"request\",\"id\":1}}'; \
                 echo '{{\"kind\":\"push\",\"n\":1}}'; {READY}; cat > \"$1/rest\""
            ),
            quick(),
        );
        assert_eq!(run.message(), r#"{"kind":"push","n":1}"#);
        run.wait_for(|status| *status == Status::Ready);
        let reply: serde_json::Value = serde_json::from_str(&run.folder.read("reply")).unwrap();
        assert_eq!(
            reply,
            serde_json::json!({ "kind": "keychain_response", "id": "keychain-1", "ok": true })
        );

        let forged = r#"{"kind":"keychain_response","id":"keychain-2","ok":true}"#;
        assert!(run.sidecar.send(forged).is_err());
        run.sidecar.send(r#"{"kind":"request","id":2}"#).unwrap();
        run.sidecar.shutdown();
        assert_eq!(
            run.folder.read("rest"),
            "{\"id\":2,\"kind\":\"request\"}\n"
        );
        assert!(run.events.try_iter().next().is_none());
    }

    // TDM-SEC-001: a key set, read or refused appears in no event for the webview and not in the log.
    #[test]
    fn keychain_keys_reach_neither_the_webview_nor_the_log() {
        const MARKER: &str = "marker-key-5150";
        for failure in [None, Some(Failure::Denied)] {
            let store = FakeKeyStore {
                failure,
                ..FakeKeyStore::default()
            };
            let items = store.items.clone();
            // Ends by itself, so that the shell writes to the log and reports a failure too.
            let run = start_with(
                store,
                &format!(
                    "echo started >&2; read probe; {READY}; \
                     echo '{{\"kind\":\"keychain_request\",\"id\":\"keychain-1\",\"action\":\"set\",\"provider\":\"codex\",\"key\":\"{MARKER}\"}}'; \
                     read reply; echo \"$reply\" > \"$1/set\"; \
                     echo '{{\"kind\":\"keychain_request\",\"id\":\"keychain-2\",\"action\":\"get\",\"provider\":\"codex\"}}'; \
                     read reply; echo \"$reply\" > \"$1/get\"; \
                     echo '{{\"kind\":\"push\",\"n\":1}}'; exit 3"
                ),
                Timing {
                    max_failures: 1,
                    ..quick()
                },
            );
            let mut seen = Vec::new();
            loop {
                match run.next() {
                    Event::Message(line) => seen.push(line),
                    Event::Status(status) => {
                        seen.push(format!("{status:?}"));
                        if matches!(status, Status::Failed { .. }) {
                            break;
                        }
                    }
                }
            }
            run.sidecar.shutdown();

            // The key did pass through the shell.
            let works = failure.is_none();
            assert_eq!(items.lock().unwrap().contains_key(&Account::Codex), works);
            assert_eq!(run.folder.read("get").contains(MARKER), works);
            assert_eq!(run.folder.read("set").contains("denied"), !works);

            assert!(seen.iter().any(|event| event.contains("push")));
            assert!(!seen.concat().contains(MARKER), "{seen:?}");
            let log = run.folder.read("data/host.log");
            assert!(log.contains("started") && log.contains("exit status: 3"));
            assert!(!log.contains(MARKER), "{log}");
        }
    }

    #[test]
    fn a_keychain_prompt_does_not_hold_up_the_relay() {
        let (user, prompt) = mpsc::channel();
        let store = FakeKeyStore {
            prompt: Some(Arc::new(Mutex::new(prompt))),
            ..FakeKeyStore::holding(Account::Claude, "a-key")
        };
        let run = start_with(
            store,
            &format!(
                "read probe; \
                 echo '{{\"kind\":\"keychain_request\",\"id\":\"keychain-1\",\"action\":\"get\",\"provider\":\"claude\"}}'; \
                 echo '{{\"kind\":\"push\",\"n\":1}}'; {READY}; \
                 read first; echo \"$first\" > \"$1/first\"; \
                 read second; echo \"$second\" > \"$1/second\"; cat >/dev/null"
            ),
            quick(),
        );
        assert_eq!(run.message(), r#"{"kind":"push","n":1}"#);
        run.wait_for(|status| *status == Status::Ready);
        run.sidecar.send(r#"{"kind":"request","id":2}"#).unwrap();
        eventually(|| run.folder.read("first").contains(r#""id":2"#));
        assert_eq!(run.folder.read("second"), "");

        user.send(()).unwrap();
        eventually(|| run.folder.read("second").contains("a-key"));
        run.sidecar.shutdown();
    }

    // TDM-SEC-001: each host counts its request ids from 1, so a late reply could be taken for the
    // answer to another request.
    #[test]
    fn a_late_keychain_reply_does_not_reach_the_next_host() {
        let (user, prompt) = mpsc::channel();
        let store = FakeKeyStore {
            prompt: Some(Arc::new(Mutex::new(prompt))),
            ..FakeKeyStore::holding(Account::Claude, "a-key")
        };
        let run = start_with(
            store,
            &format!(
                "ask() {{ echo '{{\"kind\":\"keychain_request\",\"id\":\"keychain-1\",\"action\":\"get\",\"provider\":\"'$1'\"}}'; }}; \
                 read probe; \
                 if [ ! -e \"$1/once\" ]; then : > \"$1/once\"; ask claude; exit 3; fi; \
                 ask codex; {READY}; read reply; echo \"$reply\" > \"$1/reply\"; cat >/dev/null"
            ),
            quick(),
        );
        run.wait_for(|status| *status == Status::Ready);
        user.send(()).unwrap();
        user.send(()).unwrap();
        eventually(|| run.folder.read("reply").ends_with('\n'));
        let reply = run.folder.read("reply");
        assert!(reply.contains(r#""ok":true"#), "{reply}");
        assert!(!reply.contains("a-key"), "{reply}");
        run.sidecar.shutdown();
    }

    #[test]
    fn restarts_a_host_that_exits_unexpectedly() {
        let run = start(
            &format!(
                "if [ ! -e \"$1/once\" ]; then : > \"$1/once\"; echo broke >&2; exit 3; fi; \
                 read probe; {READY}; cat >/dev/null"
            ),
            quick(),
        );
        run.wait_for(|status| *status == Status::Ready);
        let log = run.folder.read("data/host.log");
        assert!(log.contains("broke"), "{log}");
        assert!(log.contains("exit status: 3"), "{log}");
        run.sidecar.shutdown();
    }

    #[test]
    fn gives_up_after_five_failures() {
        let run = start("echo run >> \"$1/runs\"", quick());
        let status = run.wait_for(|status| matches!(status, Status::Failed { .. }));
        let Status::Failed { message } = &status else {
            unreachable!()
        };
        assert!(message.contains("5 times"), "{message}");
        assert!(message.contains("host.log"), "{message}");
        assert_eq!(run.sidecar.status(), status);
        assert_eq!(run.folder.read("runs").lines().count(), 5);
        assert!(run.sidecar.send(r#"{"kind":"request","id":1}"#).is_err());
        run.sidecar.shutdown();
    }

    #[test]
    fn failures_outside_the_window_do_not_add_up() {
        let timing = Timing {
            window: Duration::ZERO,
            ..quick()
        };
        let run = start("echo run >> \"$1/runs\"", timing);
        eventually(|| run.folder.read("runs").lines().count() > 6);
        assert_eq!(run.sidecar.status(), Status::Starting);
        run.sidecar.shutdown();
    }

    #[test]
    fn the_delay_grows() {
        let first = Duration::from_millis(500);
        let delays: Vec<_> = (1..=4).map(|n| delay(first, n).as_millis()).collect();
        assert_eq!(delays, [500, 1000, 2000, 4000]);
    }

    #[test]
    fn shutting_down_closes_stdin_and_lets_the_host_finish() {
        let timing = Timing {
            grace: Duration::from_secs(30),
            ..quick()
        };
        let run = start(
            &format!("read probe; {READY}; cat >/dev/null; echo clean > \"$1/end\""),
            timing,
        );
        run.wait_for(|status| *status == Status::Ready);
        let began = Instant::now();
        run.sidecar.shutdown();
        run.sidecar.shutdown();
        assert!(began.elapsed() < Duration::from_secs(10));
        assert_eq!(run.folder.read("end"), "clean\n");
    }

    // Quitting can begin after the last check and before the new host is known to the shell.
    #[test]
    fn a_host_started_while_quitting_sees_the_end_of_its_input() {
        let folder = Folder::new();
        let shared = Arc::new(Shared::new(FakeKeyStore::default(), Box::new(|_| {})));
        shared.lock().stopping = true;
        let spec = script_spec("cat >/dev/null; echo clean > \"$1/end\"", &folder);
        let log = Arc::new(Mutex::new(Log::new(spec.log.clone(), LOG_LIMIT)));
        let timing = Timing {
            grace: Duration::from_secs(5),
            ..quick()
        };
        let ended = run_once(&shared, &spec, &timing, &log).unwrap();
        assert!(ended.success(), "{ended}");
        assert_eq!(folder.read("end"), "clean\n");
    }

    #[test]
    fn refuses_requests_when_the_host_stops_reading() {
        let run = start(&format!("read probe; {READY}; sleep 60"), quick());
        run.wait_for(|status| *status == Status::Ready);
        let text = "x".repeat(1024 * 1024);
        let line = format!(r#"{{"kind":"request","id":1,"text":"{text}"}}"#);
        let refused = (0..40).find_map(|_| run.sidecar.send(&line).err());
        assert_eq!(refused, Some("the agent host is busy"));
        let began = Instant::now();
        run.sidecar.shutdown();
        assert!(began.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn waiting_requests_leave_bounded_room_for_replies() {
        let (input, lines, waiting) = Input::new();
        assert_eq!(input.queue("12345".into(), 4), Err("the request is too large"));
        assert_eq!(input.queue("1234".into(), 4), Ok(()));
        assert_eq!(input.queue("5".into(), 4), Err("the agent host is busy"));
        assert_eq!(input.queue("56".into(), 6), Ok(()));
        assert_eq!(input.queue("7".into(), 6), Err("the agent host is busy"));

        // What was written makes room again.
        drop(input);
        let mut written = Vec::new();
        write_lines(&mut written, lines, &waiting);
        assert_eq!(written, b"1234\n56\n");
        assert_eq!(waiting.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn shutting_down_kills_a_host_that_stays_and_what_it_started() {
        let run = start(
            &format!(
                "sleep 60 & echo $! > \"$1/child\"; echo $$ > \"$1/host\"; read probe; {READY}; wait"
            ),
            quick(),
        );
        run.wait_for(|status| *status == Status::Ready);
        let (host, child) = (run.folder.read("host"), run.folder.read("child"));
        assert!(alive(&host) && alive(&child));
        let began = Instant::now();
        run.sidecar.shutdown();
        assert!(began.elapsed() >= Duration::from_millis(300));
        assert!(!alive(&host));
        eventually(|| !alive(&child));
    }

    #[test]
    fn what_a_crashed_host_started_is_stopped() {
        let timing = Timing {
            max_failures: 1,
            ..quick()
        };
        let run = start("sleep 60 & echo $! > \"$1/child\"; exit 1", timing);
        run.wait_for(|status| matches!(status, Status::Failed { .. }));
        let child = run.folder.read("child");
        eventually(|| !alive(&child));
    }

    #[test]
    fn shutting_down_does_not_wait_for_a_restart() {
        let timing = Timing {
            first_delay: Duration::from_secs(60),
            ..quick()
        };
        let run = start("echo run >> \"$1/runs\"", timing);
        eventually(|| !run.folder.read("data/host.log").is_empty());
        let began = Instant::now();
        run.sidecar.shutdown();
        assert!(began.elapsed() < Duration::from_secs(10));
        assert_eq!(run.folder.read("runs").lines().count(), 1);
    }

    #[test]
    fn a_missing_program_is_reported() {
        let (sender, events) = mpsc::channel();
        let sidecar = Sidecar::start(
            Err("Node was not found.".into()),
            quick(),
            FakeKeyStore::default(),
            move |event| {
                let _ = sender.send(event);
            },
        );
        let Ok(Event::Status(status)) = events.recv_timeout(Duration::from_secs(10)) else {
            panic!("no status");
        };
        assert_eq!(sidecar.status(), status);
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({ "state": "failed", "message": "Node was not found." })
        );
        sidecar.shutdown();
    }

    #[test]
    fn the_log_stays_within_its_limit() {
        let folder = Folder::new();
        let mut log = Log::new(folder.0.join("host.log"), 10);
        for bytes in [&b"aaaaaa"[..], b"bbbbbb", b"cccc", b"0123456789abcdef"] {
            log.write(bytes).unwrap();
        }
        assert_eq!(folder.read("host.log"), "6789abcdef");
        assert_eq!(folder.read("host.log.1"), "bbbbbbcccc");
    }

    #[test]
    fn a_log_from_an_earlier_launch_is_appended_to() {
        let folder = Folder::new();
        fs::write(folder.0.join("host.log"), "old ").unwrap();
        Log::new(folder.0.join("host.log"), 100)
            .write(b"new")
            .unwrap();
        assert_eq!(folder.read("host.log"), "old new");
    }

    #[test]
    fn finds_node_in_order() {
        let folder = Folder::new();
        let chosen = folder.program("chosen/node");
        let usual = folder.program("usual/node");
        let on_path = folder.program("path/node");
        let usual_name = usual.to_str().unwrap();
        let path = on_path.parent().unwrap().as_os_str();

        let found = find_node(Some(chosen.as_os_str()), &[usual_name], Some(path));
        assert_eq!(found, Ok(chosen));
        let missing = folder.0.join("missing");
        let found = find_node(Some(missing.as_os_str()), &[usual_name], Some(path));
        assert_eq!(found, Ok(usual));
        assert_eq!(find_node(None, &[], Some(path)), Ok(on_path));
        assert!(find_node(None, &[], None)
            .unwrap_err()
            .contains("TANDEM_NODE"));
    }

    #[test]
    fn adds_the_usual_folders_to_the_path() {
        let path = child_path(
            Some(OsStr::new("/usr/bin:/usr/local/bin")),
            Path::new("/u"),
        );
        assert_eq!(
            path,
            "/usr/bin:/usr/local/bin:/opt/homebrew/bin:/u/.local/bin"
        );
    }

    // The app looks for host/dist/main.js in its resources, and only tools/build-app.sh may need
    // the staged folder.
    #[test]
    fn only_the_app_build_bundles_the_staged_host() {
        let parse = |text| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let base = parse(include_str!("../tauri.conf.json"));
        assert!(base["bundle"]["resources"].is_null());

        let bundle = parse(include_str!("../tauri.bundle.conf.json"));
        assert_eq!(
            bundle["bundle"]["resources"],
            serde_json::json!({
                "../build/stage/host": "host",
                "../build/stage/node_modules": "node_modules"
            })
        );
    }
}
