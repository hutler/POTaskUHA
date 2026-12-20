use potask_connectors::*;
use serde_json::json;
use std::{fs, process::Command};

#[test]
fn shnir_profile_and_exact_keys() {
    let mut profile = json!({"schema_version":1,"project":"game","shnir":{"instance":"diagnostics","origin":"https://127.0.0.1:7444","project_id":"tide"},
        "smelter":{"instance":"lab","origin":"https://ci.example.org","project":"tide"},"lode":{"instance":"source","origin":"https://lode.example.org","depot":"game","branch":"main"}});
    validate_suite(&profile).unwrap();
    profile["shnir"]["origin"] = json!("https://example.org/logs");
    assert!(validate_suite(&profile).is_err());
    assert_eq!(
        keys("fix/TIDE-142-save TIDE-142 (TIDE-19) XTIDE-14x xTIDE-14 TIDE-01 TIDE-14_2"),
        ["TIDE-142", "TIDE-19"]
    );
}

#[test]
fn local_commit_and_restricted_roots() {
    let d = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let r = Command::new("git")
            .current_dir(d.path())
            .args([
                "-c",
                "user.name=pilot",
                "-c",
                "user.email=pilot@example.invalid",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(r.status.success());
    };
    run(&["init", "-b", "main", "client"]);
    run(&[
        "-C",
        "client",
        "commit",
        "--allow-empty",
        "-m",
        "TIDE-142 fix",
    ]);
    let mut cfg = json!({"schema_version":1,"projects":[{"project_id":"p","root":d.path(),"connections":[{"kind":"git","instance":"git","project":"client","path":"client","branch":"main","roles":["owner"]}]}]});
    let config = d.path().join("integrations.json");
    fs::write(&config, cfg.to_string()).unwrap();
    let git = bindings(d.path()).unwrap().remove(0);
    let first = git.fetch("").unwrap();
    assert_eq!(first.items[0]["keys"], json!(["TIDE-142"]));
    assert!(git.fetch(&first.cursor).unwrap().items.is_empty());
    run(&[
        "-C",
        "client",
        "commit",
        "--allow-empty",
        "-m",
        "TIDE-14 later",
    ]);
    let second = git.fetch(&first.cursor).unwrap();
    assert_eq!(second.items[1], first.items[0]);
    cfg["projects"][0]["connections"][0]["path"] = json!("../other");
    fs::write(config, cfg.to_string()).unwrap();
    assert!(bindings(d.path()).is_err());
}

#[test]
fn package_bytes_and_project_are_checked() {
    let d = tempfile::tempdir().unwrap();
    let config = json!({"schema_version":1,"projects":[{"project_id":"p","root":d.path(),"connections":[{"kind":"smelter","instance":"ci","project":"game","path":"export.json","roles":["qa"]}]}]});
    fs::write(d.path().join("integrations.json"), config.to_string()).unwrap();
    let mut data = json!({"schema_version":1,"instance":"ci","project":"game","items":[{"id":"pkg","run_id":"run","attempt_id":"1","platform":"pc","package":{"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","name":"Game.zip","size":3,"file":"game.zip"},"sources":[]}]});
    let path = d.path().join("export.json");
    fs::write(&path, data.to_string()).unwrap();
    let binding = bindings(d.path()).unwrap().remove(0);
    let artifact = d.path().join("game.zip");
    fs::write(&artifact, "abc").unwrap();
    let read = || binding.fetch("");
    assert_eq!(read().unwrap().items[0]["quality"], "missing");
    fs::write(&artifact, "abd").unwrap();
    assert_eq!(read().unwrap().rejects.len(), 1);
    data["project"] = json!("other");
    fs::write(&path, data.to_string()).unwrap();
    assert!(matches!(read(), Err(Fault::Denied)));
}
