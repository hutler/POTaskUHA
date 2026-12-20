use std::process::Command;

#[test]
fn version_needs_no_runtime_or_working_tree() {
    let dir = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_potask"))
        .current_dir(dir.path())
        .env("PATH", "")
        .arg("--version")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        concat!("potask ", env!("CARGO_PKG_VERSION"))
    );
}
