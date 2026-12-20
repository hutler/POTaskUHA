use super::*;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn output(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new("git");
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
            cmd.env_remove(k);
        }
    }
    let mut child = cmd
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(dir)
        .args([
            "--no-replace-objects",
            "--no-pager",
            "-c",
            "log.showSignature=false",
            "-c",
            "protocol.allow=never",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| Fault::Offline)?;
    let stdout = child.stdout.take().ok_or(Fault::Offline)?;
    let read = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let start = Instant::now();
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let bytes = read
                .join()
                .map_err(|_| Fault::Offline)?
                .map_err(|_| Fault::Offline)?;
            if bytes.len() > 8 * 1024 * 1024 {
                return Err(Fault::Invalid);
            }
            return if status.success() {
                Ok(bytes)
            } else {
                Err(Fault::Offline)
            };
        }
        if start.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Fault::Offline);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub(super) fn fetch(src: &Connection, path: &Path, cursor: &str) -> Result<Page> {
    if !path.join(".git").is_dir() && !path.join("HEAD").is_file() {
        return Err(Fault::Denied);
    }
    let branch = src.branch.as_deref().ok_or(Fault::Invalid)?;
    if !profile::valid_branch(branch) {
        return Err(Fault::Invalid);
    }
    let head = String::from_utf8(output(
        path,
        &[
            "rev-parse",
            "--verify",
            &format!("refs/heads/{branch}^{{commit}}"),
        ],
    )?)
    .map_err(|_| Fault::Invalid)?;
    let head = head.trim();
    if !oid(head) {
        return Err(Fault::Invalid);
    }
    let (tip, skip) = cursor
        .split_once(':')
        .and_then(|(id, n)| Some((id, n.parse::<usize>().ok()?)))
        .filter(|(id, _)| oid(id))
        .unwrap_or((head, 0));
    // Keep a pinned head while paging. New heads are scanned afresh, even after force-push.
    let mut items = Vec::new();
    if cursor != head {
        let bytes = output(
            path,
            &[
                "log",
                "--no-notes",
                "--format=%H%x00%B%x00",
                "--max-count=101",
                &format!("--skip={skip}"),
                tip,
                "--",
            ],
        )?;
        let text = String::from_utf8_lossy(&bytes);
        let mut fields = text.split('\0');
        while let (Some(id), Some(body)) = (fields.next(), fields.next()) {
            let source = git_source(&src.instance, &src.project, id.trim())?;
            items.push(json!({"source":source,"keys":keys(body)}));
        }
    }
    let more = items.len() > 100;
    items.truncate(100);
    Ok(Page {
        items,
        rejects: vec![],
        cursor: if more {
            format!("{tip}:{}", skip + 100)
        } else {
            tip.into()
        },
        more,
    })
}
