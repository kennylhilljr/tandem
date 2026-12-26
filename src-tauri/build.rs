fn main() {
    // A development build runs the host from the repository. Leaving the resources out lets
    // `cargo test` work before the host is built.
    if tauri_build::is_dev() && std::env::var_os("TAURI_CONFIG").is_none() {
        std::env::set_var("TAURI_CONFIG", r#"{"bundle":{"resources":null}}"#);
    }
    tauri_build::build()
}
