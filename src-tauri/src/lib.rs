/// Starts the Tandem window and blocks until the app quits.
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("failed to run Tandem");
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
