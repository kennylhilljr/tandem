mod keychain;
mod relay;
mod sidecar;

use std::env;
use std::path::PathBuf;

use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

use keychain::SystemKeychain;
use sidecar::{Event, Sidecar, Spec, Status, Timing};

/// Starts the Tandem window and the agent host, and blocks until the app quits.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let host = Sidecar::start(
                spec(app.handle()),
                Timing::default(),
                SystemKeychain,
                move |event| {
                    // Fails only while the app is closing.
                    let _ = match event {
                        Event::Message(line) => handle.emit("host-message", line),
                        Event::Status(status) => handle.emit("host-status", status),
                    };
                },
            );
            app.manage(host);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![host_send, host_status])
        .build(tauri::generate_context!())
        .expect("failed to run Tandem")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(host) = app.try_state::<Sidecar>() {
                    host.shutdown();
                }
            }
        });
}

#[tauri::command]
fn host_send(line: String, host: State<'_, Sidecar>) -> Result<(), &'static str> {
    host.send(&line)
}

#[tauri::command]
fn host_status(host: State<'_, Sidecar>) -> Status {
    host.status()
}

// What to run, or why it cannot be run, in words for the window.
fn spec(app: &AppHandle) -> Result<Spec, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("The home folder was not found: {error}."))?;
    let path = env::var_os("PATH");
    let node = sidecar::find_node(
        env::var_os("TANDEM_NODE").as_deref(),
        &["/opt/homebrew/bin/node", "/usr/local/bin/node"],
        path.as_deref(),
    )?;
    // A development build runs from the repository, a built app from its own resources.
    let root = if tauri::is_dev() {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
    } else {
        app.path()
            .resource_dir()
            .map_err(|error| format!("The app's resources were not found: {error}."))?
    };
    let main = root.join("host/dist/main.js");
    if !main.is_file() {
        return Err(format!(
            "The agent host is missing at {}. Build it with npm run build --workspace host, \
             or rebuild the app.",
            main.display()
        ));
    }
    // The same folder the host uses for its store.
    let data = env::var_os("TANDEM_DATA_DIR")
        .filter(|folder| !folder.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("Library/Application Support/Tandem"));
    Ok(Spec {
        program: node,
        args: vec![main.into()],
        path: sidecar::child_path(path.as_deref(), &home),
        log: data.join("host.log"),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    #[test]
    fn config_has_one_window_and_no_remote_origins() {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        let windows = config["app"]["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["title"], "Tandem");

        let csp = config["app"]["security"]["csp"].as_str().unwrap();
        assert!(csp.starts_with("default-src 'self';"));
        for source in csp.split(';').flat_map(|d| d.split_whitespace().skip(1)) {
            assert!(
                ["'self'", "'none'", "ipc:"].contains(&source),
                "unexpected CSP source: {source}"
            );
        }
    }
}
