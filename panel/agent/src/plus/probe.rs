//! Checks that can only be made from inside the machine.
//!
//! The panel's monitors look at a server from outside: a URL, a port, a ping.
//! Whether a worker process is still running, whether last night's dump is on
//! the disk, whether a queue is draining — those are answered here: by looking
//! for a process, or by running a short script whose exit code is the verdict
//! and whose output is the explanation.
//!
//! A script runs as root, like a scheduled task does; only an administrator can
//! set one, through the panel.

use std::time::Duration;

use axum::{routing::post, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;

use crate::routes::AppState;

/// A check script gets this long; a check is not a job.
const SCRIPT_SECS: u64 = 30;
/// As much of a script's output as is kept for the alert.
const OUTPUT_MAX: usize = 2000;

#[derive(Deserialize)]
struct Probe {
    kind: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    script: String,
}

/// How many of `(pid, command line)` are the process asked for: the name
/// anywhere in the command line, as `ps -ef | grep` would find it — without
/// this agent itself and without kernel threads (which have no command line).
pub fn matching(procs: &[(u32, String)], name: &str, me: u32) -> usize {
    let name = name.trim();
    if name.is_empty() {
        return 0;
    }
    procs.iter().filter(|(pid, cmd)| *pid != me && !cmd.is_empty() && cmd.contains(name)).count()
}

fn processes() -> Vec<(u32, String)> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    dir.flatten()
        .filter_map(|e| {
            let pid: u32 = e.file_name().to_str()?.parse().ok()?;
            let raw = std::fs::read(e.path().join("cmdline")).ok()?;
            Some((pid, String::from_utf8_lossy(&raw).replace('\0', " ").trim().to_string()))
        })
        .collect()
}

/// The last `keep` characters of what a script printed.
pub fn tail_of(output: &str, keep: usize) -> String {
    let text = output.trim();
    let count = text.chars().count();
    if count <= keep {
        text.to_string()
    } else {
        format!("…{}", text.chars().skip(count - keep).collect::<String>())
    }
}

async fn run_script(script: &str) -> Value {
    run(script, SCRIPT_SECS, &[], OUTPUT_MAX).await
}

/// Whether this process is a systemd service, and so inside its unit's sandbox:
/// most of the filesystem read-only, `/home` and `/root` hidden, a `/tmp` of its
/// own. A command an administrator sends must see and change the machine as a
/// root shell would, so it is run in a unit of its own, as scheduled tasks are.
fn sandboxed() -> bool {
    std::env::var_os("INVOCATION_ID").is_some() && std::path::Path::new("/run/systemd/system").is_dir()
}

/// `value` as one word of a shell script.
pub fn quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// A file only root reads, for a script or a payload on its way to a unit of its own.
pub fn stage(bytes: &[u8], ext: &str) -> Result<String, String> {
    let dir = format!("{}/exec", super::VAR);
    super::private_dir(&dir).map_err(|e| format!("{dir}：{e}"))?;
    clear_old(&dir);
    let path = format!("{dir}/{}.{ext}", uuid::Uuid::new_v4().simple());
    super::write_atomic(&path, bytes, 0o600)?;
    Ok(path)
}

/// What an agent that was restarted in the middle of a command left in `dir`:
/// nothing staged there is of use longer than the longest command may run.
fn clear_old(dir: &str) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(2 * 3600));
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// The unit named in a `/proc/<pid>/cgroup`, if it is one made for a command
/// (upstream names those `dockpanel-op-…`) — never a service of the machine's.
fn unit_of(cgroup: &str) -> Option<String> {
    cgroup.lines().filter_map(|l| l.rsplit('/').next()).map(str::trim).find(|u| u.starts_with("dockpanel-op-") && u.ends_with(".service")).map(str::to_string)
}

/// Waits to be told to stop; for ever when nobody can tell.
async fn halted(halt: Option<&tokio::sync::Notify>) {
    match halt {
        Some(n) => n.notified().await,
        None => std::future::pending().await,
    }
}

/// Ends the unit whose cgroup is written in `file`: asked first, and made to
/// five seconds later. The file is empty until the unit is up.
async fn end_unit(file: &str) {
    for _ in 0..50 {
        if let Some(unit) = std::fs::read_to_string(file).ok().and_then(|c| unit_of(&c)) {
            let _ = crate::safe_cmd::safe_command("systemctl").args(["stop", "--no-block", &unit]).output().await;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let _ = crate::safe_cmd::safe_command("systemctl").args(["kill", "--signal=SIGKILL", &unit]).output().await;
            });
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// How a command that did not come to its own end is reported: with what it had
/// printed by then, since that says where it stood.
fn cut_short(code: i32, printed: &str, why: &str, ms: u64, keep: usize) -> Value {
    let printed = tail_of(printed, keep);
    let output = if printed.is_empty() { why.to_string() } else { format!("{printed}\n— {why}") };
    json!({ "ok": false, "code": code, "output": output, "ms": ms, "stopped": code == STOPPED })
}

/// The code of a command somebody stopped, as a shell reports an interrupted one.
const STOPPED: i32 = 130;

/// Runs `script` with bash as root, in a clean environment plus `env`, for at
/// most `secs`; what it started is stopped with it. The answer has `ok`, `code`
/// (124 when it ran out of time), the end of the `output` and `ms`.
pub async fn run(script: &str, secs: u64, env: &[(String, String)], keep: usize) -> Value {
    run_with(script, &[], secs, env, keep, None).await
}

/// [`run`], with words the script reads as `$1`, `$2`, …, and ended early when `halt` is notified.
pub async fn run_with(script: &str, words: &[&str], secs: u64, env: &[(String, String)], keep: usize, halt: Option<&tokio::sync::Notify>) -> Value {
    if !sandboxed() {
        return run_here(script, words, secs, env, keep, halt).await;
    }
    // The variables go in a file the shell reads, not through systemd, which
    // would expand `$` and `%` in them on the way.
    let exports: String = env.iter().map(|(k, v)| format!("export {k}={}\n", quoted(v))).collect();
    // What it prints goes to a file of ours, so that it is there however the command ends.
    let mut staged = Vec::new();
    for (bytes, ext) in [(exports.as_bytes(), "env"), (script.as_bytes(), "sh"), (&b""[..], "out"), (&b""[..], "unit")] {
        match stage(bytes, ext) {
            Ok(f) => staged.push(f),
            Err(e) => {
                staged.iter().for_each(|f| drop(std::fs::remove_file(f)));
                return json!({ "ok": false, "code": 127, "output": format!("准备不了脚本：{e}"), "ms": 0 });
            }
        }
    }
    let started = std::time::Instant::now();
    // Sourced, so that the script's own line numbers are the ones in its error messages.
    let mut cmd = crate::safe_cmd::safe_command_unsandboxed("/bin/bash", &[]);
    cmd.args(["-c", r#"vars=$1; body=$2; exec >"$3" 2>&1; cat /proc/self/cgroup >"$4"; shift 4; . "$vars"; . "$body""#, "dpplus-exec"]).args(&staged).args(words);
    let mut stopped = false;
    let end = {
        let work = cmd.output_with_timeout(Duration::from_secs(secs));
        tokio::pin!(work);
        tokio::select! {
            r = &mut work => r,
            _ = halted(halt) => {
                stopped = true;
                end_unit(&staged[3]).await;
                work.await
            }
        }
    };
    let ms = started.elapsed().as_millis() as u64;
    let printed = super::tail_file(&staged[2], 512 * 1024);
    staged.iter().for_each(|f| drop(std::fs::remove_file(f)));
    match end {
        // systemd calls a unit ended by its request a success: the flag decides.
        _ if stopped => cut_short(STOPPED, &printed, "已停止", ms, keep),
        Ok(o) => {
            let code = o.status.code().unwrap_or(128);
            // Its own output is only the reason a unit could not be started.
            let text = if printed.trim().is_empty() && code != 0 { String::from_utf8_lossy(&o.stderr).into_owned() } else { printed };
            json!({ "ok": code == 0, "code": code, "output": tail_of(&text, keep), "ms": ms })
        }
        Err(e) if e.contains("timed out") => cut_short(124, &printed, &format!("超过 {secs} 秒没有结束，已被终止"), ms, keep),
        Err(e) => json!({ "ok": false, "code": 127, "output": format!("启动不了：{e}"), "ms": ms }),
    }
}

/// The same, as a child of this process: where there is no systemd to ask (a
/// container, a test), and so no sandbox to leave either.
async fn run_here(script: &str, words: &[&str], secs: u64, env: &[(String, String)], keep: usize, halt: Option<&tokio::sync::Notify>) -> Value {
    let mut cmd = tokio::process::Command::new("/bin/bash");
    cmd.arg("-c")
        .arg(script)
        .arg("dpplus-exec")
        .args(words)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", "/root")
        .env("LANG", "C.UTF-8")
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .current_dir("/")
        .process_group(0)
        .kill_on_drop(true);
    let started = std::time::Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "code": 127, "output": format!("脚本启动不了：{e}"), "ms": 0 }),
    };
    let pid = child.id().unwrap_or(0) as i32;
    let (out, err) = (child.stdout.take(), child.stderr.take());
    // Read to the end while it runs, keeping only the last of it: a script that
    // prints more than a pipe holds would otherwise stand still.
    async fn drain(from: Option<impl tokio::io::AsyncRead + Unpin>) -> Vec<u8> {
        let (mut kept, mut buf) = (Vec::new(), [0u8; 8192]);
        let Some(mut from) = from else { return kept };
        while let Ok(n) = from.read(&mut buf).await {
            if n == 0 {
                break;
            }
            kept.extend_from_slice(&buf[..n]);
            if kept.len() > 512 * 1024 {
                kept.drain(..kept.len() - 256 * 1024);
            }
        }
        kept
    }
    let reader = tokio::spawn(async move {
        let (mut a, b) = tokio::join!(drain(out), drain(err));
        a.extend(b);
        a
    });
    let mut stopped = false;
    let status = tokio::select! {
        r = tokio::time::timeout(Duration::from_secs(secs), child.wait()) => r.ok(),
        _ = halted(halt) => {
            stopped = true;
            None
        }
    };
    let ms = started.elapsed().as_millis() as u64;
    match status {
        Some(Ok(st)) => {
            let output = tokio::time::timeout(Duration::from_secs(2), reader).await.ok().and_then(|r| r.ok()).unwrap_or_default();
            let code = st.code().unwrap_or(128);
            json!({ "ok": code == 0, "code": code, "output": tail_of(&String::from_utf8_lossy(&output), keep), "ms": ms })
        }
        Some(Err(e)) => json!({ "ok": false, "code": 1, "output": format!("等不到脚本结束：{e}"), "ms": ms }),
        None => {
            // The whole group: what the script started must not outlive it.
            if pid > 0 {
                unsafe { libc::kill(-pid, libc::SIGKILL) };
            }
            let _ = child.wait().await;
            let printed = tokio::time::timeout(Duration::from_secs(2), reader).await.ok().and_then(|r| r.ok()).unwrap_or_default();
            let printed = String::from_utf8_lossy(&printed);
            if stopped { cut_short(STOPPED, &printed, "已停止", ms, keep) } else { cut_short(124, &printed, &format!("超过 {secs} 秒没有结束，已被终止"), ms, keep) }
        }
    }
}

async fn probe(Json(p): Json<Probe>) -> Json<Value> {
    match p.kind.as_str() {
        "process" => {
            let name = p.name.trim().to_string();
            let found = tokio::task::spawn_blocking(move || matching(&processes(), &name, std::process::id())).await.unwrap_or(0);
            Json(json!({ "ok": found > 0, "count": found, "output": if found > 0 { String::new() } else { format!("没有找到进程 {}", p.name.trim()) }, "ms": 0 }))
        }
        "script" if !p.script.trim().is_empty() => Json(run_script(&p.script).await),
        "script" => Json(json!({ "ok": false, "code": 2, "output": "没有设置检查脚本", "ms": 0 })),
        other => Json(json!({ "ok": false, "code": 2, "output": format!("不认识的检查类型 {other}"), "ms": 0 })),
    }
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/probe", post(probe))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_found_by_its_command_line_and_the_agent_does_not_count_itself() {
        let procs = vec![(1, "/sbin/init".to_string()), (40, "java -jar /opt/app/order-service.jar".to_string()), (41, "java -jar /opt/app/order-service.jar --worker".to_string()), (77, "dockpanel-agent probing order-service".to_string()), (2, String::new())];
        assert_eq!(matching(&procs, "order-service", 77), 2);
        assert_eq!(matching(&procs, " /sbin/init ", 77), 1);
        assert_eq!(matching(&procs, "nginx", 77), 0);
        // An empty name matches nothing, not everything.
        assert_eq!(matching(&procs, "  ", 77), 0);
    }

    #[test]
    fn long_output_keeps_its_end() {
        assert_eq!(tail_of("  ok\n", OUTPUT_MAX), "ok");
        let long = format!("{}END", "x".repeat(5000));
        let kept = tail_of(&long, OUTPUT_MAX);
        assert!(kept.starts_with('…') && kept.ends_with("END") && kept.chars().count() == OUTPUT_MAX + 1);
    }

    #[test]
    fn the_unit_to_stop_is_read_from_its_own_cgroup() {
        assert_eq!(unit_of("0::/system.slice/dockpanel-op-7f.service\n").as_deref(), Some("dockpanel-op-7f.service"));
        assert_eq!(unit_of("12:pids:/\n1:name=systemd:/system.slice/dockpanel-op-1.service\n").as_deref(), Some("dockpanel-op-1.service"));
        assert_eq!(unit_of("0::/system.slice/nginx.service\n"), None);
        // Never the agent itself, and nothing where there is no service.
        assert_eq!(unit_of("0::/system.slice/dockpanel-agent.service\n"), None);
        assert_eq!(unit_of("0::/user.slice/session-3.scope\n"), None);
        assert_eq!(unit_of(""), None);
    }

    #[tokio::test]
    async fn a_command_cut_short_still_says_what_it_printed() {
        let late = run("echo step one; sleep 20", 1, &[], 1000).await;
        assert_eq!(late["code"].as_i64(), Some(124));
        assert!(late["output"].as_str().unwrap().starts_with("step one\n— 超过 1 秒"), "{late}");
        let halt = tokio::sync::Notify::new();
        halt.notify_one();
        let ended = run_with("echo begun; sleep 20", &[], 20, &[], 1000, Some(&halt)).await;
        assert!(ended["stopped"].as_bool() == Some(true) && ended["code"].as_i64() == Some(130) && ended["ms"].as_u64().unwrap() < 5000, "{ended}");
        assert!(ended["output"].as_str().unwrap().ends_with("已停止"), "{ended}");
    }

    #[test]
    fn a_value_is_one_word_whatever_is_in_it() {
        assert_eq!(quoted("plain"), "'plain'");
        assert_eq!(quoted("it's $HOME `id` %n"), r"'it'\''s $HOME `id` %n'");
        assert_eq!(quoted(""), "''");
    }

    #[tokio::test]
    async fn the_exit_code_is_the_verdict_and_the_output_the_reason() {
        let fine = run_script("echo all good").await;
        assert_eq!((fine["ok"].as_bool(), fine["code"].as_i64(), fine["output"].as_str()), (Some(true), Some(0), Some("all good")));
        let bad = run_script("echo queue is 900 deep >&2; exit 3").await;
        assert_eq!((bad["ok"].as_bool(), bad["code"].as_i64(), bad["output"].as_str()), (Some(false), Some(3), Some("queue is 900 deep")));
    }
}
