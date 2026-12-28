//! Server-level scheduled tasks: scripts that belong to the machine rather than
//! to one site, run as root (or a named account) with a timeout, a log per run
//! and a result the panel can alert on.
//!
//! Each task is a systemd timer plus a oneshot service that starts this binary
//! with `--plus-cron-run <id>`. Schedules therefore keep firing while the agent
//! daemon is down or being updated, a task never overlaps itself, and nothing
//! here touches the crontabs upstream manages for sites.

use std::io::Write;
use std::os::unix::process::CommandExt;

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};

use super::{err, run, ApiErr};
use crate::routes::AppState;

const UNIT_DIR: &str = "/etc/systemd/system";
/// Where a run's copy of its script lives.
const RUN_DIR: &str = "/run/dpplus-cron";
const LOG_DIR: &str = "/var/log/dpplus/cron";

fn etc_dir() -> String {
    format!("{}/cron", super::ETC)
}
fn hist_dir() -> String {
    format!("{}/cron", super::VAR)
}
fn job_file(id: &str) -> String {
    format!("{}/{id}.json", etc_dir())
}
fn script_file(id: &str) -> String {
    format!("{}/{id}.sh", etc_dir())
}
fn hist_file(id: &str) -> String {
    format!("{}/{id}.jsonl", hist_dir())
}
fn unit(id: &str, kind: &str) -> String {
    format!("dpplus-cron-{id}.{kind}")
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Job {
    pub id: String,
    pub name: String,
    pub schedule: String,
    /// `shell` runs `script`; `url` fetches `url`.
    pub kind: String,
    pub script: String,
    pub url: String,
    pub user: String,
    pub timeout_secs: u64,
    pub enabled: bool,
    pub keep_runs: u32,
}

impl Default for Job {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            schedule: String::new(),
            kind: "shell".into(),
            script: String::new(),
            url: String::new(),
            user: "root".into(),
            timeout_secs: 3600,
            enabled: true,
            keep_runs: 30,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct RunResult {
    pub id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub duration_ms: i64,
    pub exit_code: i32,
    /// `ok`, `fail` or `timeout`.
    pub status: String,
    pub log: String,
    pub tail: String,
}

fn valid_id(id: &str) -> bool {
    (6..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn user_exists(user: &str) -> bool {
    std::fs::read_to_string("/etc/passwd")
        .map(|p| p.lines().any(|l| l.split(':').next() == Some(user)))
        .unwrap_or(false)
}

// ── cron expression → systemd calendar ──────────────────────────────────────

fn num(s: &str, names: &[&str], base: u32) -> Option<u32> {
    if let Ok(n) = s.parse::<u32>() {
        return Some(n);
    }
    let l = s.to_ascii_lowercase();
    names.iter().position(|n| *n == l).map(|p| p as u32 + base)
}

/// One cron field as a list of `(first, last, step)` ranges.
fn ranges(field: &str, min: u32, max: u32, names: &[&str], base: u32) -> Result<Vec<(u32, u32, u32, bool)>, String> {
    let mut out = Vec::new();
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => (r, Some(s.parse::<u32>().ok().filter(|n| *n >= 1).ok_or_else(|| format!("步长不合法：{part}"))?)),
            None => (part, None),
        };
        let (a, b, star) = if range == "*" {
            (min, max, true)
        } else if let Some((x, y)) = range.split_once('-') {
            let a = num(x, names, base).ok_or_else(|| format!("无法识别：{part}"))?;
            let b = num(y, names, base).ok_or_else(|| format!("无法识别：{part}"))?;
            (a, b, false)
        } else {
            let a = num(range, names, base).ok_or_else(|| format!("无法识别：{part}"))?;
            (a, if step.is_some() { max } else { a }, false)
        };
        if a < min || b > max || a > b {
            return Err(format!("超出范围 {min}-{max}：{part}"));
        }
        out.push((a, b, step.unwrap_or(1), star));
    }
    Ok(out)
}

fn calendar_field(field: &str, min: u32, max: u32, names: &[&str]) -> Result<String, String> {
    let parts: Vec<String> = ranges(field, min, max, names, min)?
        .into_iter()
        .map(|(a, b, step, star)| match (star, step, a == b) {
            (true, 1, _) => "*".to_string(),
            (true, s, _) => format!("{min}/{s}"),
            (false, 1, true) => a.to_string(),
            (false, 1, false) => format!("{a}..{b}"),
            (false, s, _) if b == max => format!("{a}/{s}"),
            (false, s, _) => format!("{a}..{b}/{s}"),
        })
        .collect();
    Ok(parts.join(","))
}

const DOW: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

fn weekday_field(field: &str) -> Result<Option<String>, String> {
    if field == "*" || field == "?" {
        return Ok(None);
    }
    let names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    let mut days: Vec<u32> = Vec::new();
    for (a, b, step, _) in ranges(field, 0, 7, &names, 0)? {
        let mut d = a;
        while d <= b {
            if !days.contains(&(d % 7)) {
                days.push(d % 7);
            }
            d += step;
        }
    }
    if days.len() == 7 {
        return Ok(None);
    }
    days.sort_unstable();
    Ok(Some(days.iter().map(|d| DOW[*d as usize]).collect::<Vec<_>>().join(",")))
}

/// cron takes a day field that begins with `*`, `*/2` included, for "no limit".
fn unlimited(field: &str) -> bool {
    field.starts_with(['*', '?'])
}

/// Translate a five-field cron expression into `OnCalendar=` values.
pub fn to_oncalendar(expr: &str) -> Result<Vec<String>, String> {
    let e = expr.trim();
    let macro_expr = match e {
        "@hourly" => Some("*-*-* *:00:00"),
        "@daily" | "@midnight" => Some("*-*-* 00:00:00"),
        "@weekly" => Some("Sun *-*-* 00:00:00"),
        "@monthly" => Some("*-*-01 00:00:00"),
        "@yearly" | "@annually" => Some("*-01-01 00:00:00"),
        _ => None,
    };
    if let Some(m) = macro_expr {
        return Ok(vec![m.to_string()]);
    }
    let f: Vec<&str> = e.split_whitespace().collect();
    if f.len() != 5 {
        return Err("执行周期需要 5 段：分 时 日 月 周（例如 */5 * * * *）".into());
    }
    let minute = calendar_field(f[0], 0, 59, &[])?;
    let hour = calendar_field(f[1], 0, 23, &[])?;
    let dom = calendar_field(f[2], 1, 31, &[])?;
    let mon = calendar_field(f[3], 1, 12, &MONTHS)?;
    let dow = weekday_field(f[4])?;
    let time = format!("{hour}:{minute}:00");
    Ok(match dow {
        // cron fires when EITHER the day of month or the weekday matches, unless
        // one of them is no limit in its eyes: then both have to.
        Some(d) if !unlimited(f[2]) && !unlimited(f[4]) => vec![format!("{d} *-{mon}-* {time}"), format!("*-{mon}-{dom} {time}")],
        Some(d) => vec![format!("{d} *-{mon}-{dom} {time}")],
        // Every weekday spelled out: one of the two always matches.
        None if !unlimited(f[2]) && !unlimited(f[4]) => vec![format!("*-{mon}-* {time}")],
        None => vec![format!("*-{mon}-{dom} {time}")],
    })
}

// ── Validation and files ────────────────────────────────────────────────────

fn validate(job: &Job) -> Result<Vec<String>, String> {
    if !valid_id(&job.id) {
        return Err("任务编号不合法".into());
    }
    if job.name.trim().is_empty() || job.name.len() > 120 || job.name.chars().any(|c| c.is_control()) {
        return Err("任务名称不能为空，且不超过 120 个字符".into());
    }
    let cal = to_oncalendar(&job.schedule)?;
    match job.kind.as_str() {
        "shell" => {
            if job.script.trim().is_empty() {
                return Err("脚本内容不能为空".into());
            }
            if job.script.len() > 256 * 1024 || job.script.contains('\0') {
                return Err("脚本内容超过 256KB 或含有非法字符".into());
            }
        }
        "url" => {
            let u = job.url.trim();
            if !(u.starts_with("http://") || u.starts_with("https://")) || u.len() > 2000 || u.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err("访问地址必须是 http:// 或 https:// 开头的 URL".into());
            }
        }
        _ => return Err("任务类型只能是 shell 或 url".into()),
    }
    if !job.user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) || job.user.is_empty() || !user_exists(&job.user) {
        return Err(format!("系统中不存在用户：{}", job.user));
    }
    if !(5..=7 * 86400).contains(&job.timeout_secs) {
        return Err("超时时间需在 5 秒到 7 天之间".into());
    }
    if !(1..=1000).contains(&job.keep_runs) {
        return Err("保留的日志份数需在 1～1000 之间".into());
    }
    Ok(cal)
}

fn load(id: &str) -> Option<Job> {
    serde_json::from_str(&std::fs::read_to_string(job_file(id)).ok()?).ok()
}

fn all_jobs() -> Vec<Job> {
    let mut out: Vec<Job> = std::fs::read_dir(etc_dir())
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string))
                .filter_map(|id| load(&id))
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn timer_text(job: &Job, calendars: &[String]) -> String {
    let mut timer = format!("[Unit]\nDescription=DockPanel Plus schedule for task {}\n\n[Timer]\n", job.id);
    for c in calendars {
        timer.push_str(&format!("OnCalendar={c}\n"));
    }
    timer.push_str(&format!("AccuracySec=1s\nUnit={}\n\n[Install]\nWantedBy=timers.target\n", unit(&job.id, "service")));
    timer
}

fn write_units(job: &Job, calendars: &[String]) -> Result<(), String> {
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(str::to_string))
        .unwrap_or_else(|| "/usr/local/bin/dockpanel-agent".to_string());
    let service = format!(
        "[Unit]\nDescription=DockPanel Plus scheduled task {id}\n\n[Service]\nType=oneshot\nExecStart={exe} --plus-cron-run {id}\nTimeoutStartSec={t}\nKillMode=control-group\n",
        id = job.id,
        t = job.timeout_secs + 60,
    );
    super::write_atomic(&format!("{UNIT_DIR}/{}", unit(&job.id, "service")), service.as_bytes(), 0o644)?;
    super::write_atomic(&format!("{UNIT_DIR}/{}", unit(&job.id, "timer")), timer_text(job, calendars).as_bytes(), 0o644)
}

fn last_result(id: &str) -> Option<RunResult> {
    let text = super::tail_file(&hist_file(id), 16 * 1024);
    text.lines().rev().find_map(|l| serde_json::from_str(l).ok())
}

// ── The oneshot runner (`--plus-cron-run <id>`) ─────────────────────────────

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Run one task to completion. Returns the process exit code.
pub fn run_oneshot(id: &str) -> i32 {
    if !valid_id(id) {
        eprintln!("invalid task id");
        return 2;
    }
    let Some(job) = load(id) else {
        eprintln!("task {id} not found");
        return 2;
    };
    let start = now_ms();
    // A task does not overlap itself, so what is still marked did not finish.
    settle(&job, "");
    // A run that never got going is a failed run: without a record the panel
    // would raise no alert and the task would look as if it had not been due.
    let never_ran = |why: String| {
        eprintln!("task {id} could not run: {why}");
        let _ = std::fs::create_dir_all(hist_dir());
        append(&job, start, 2, "fail", "", format!("任务没有运行：{why}"));
        2
    };
    let dir = format!("{LOG_DIR}/{id}");
    if let Err(e) = super::private_dir(super::LOGS).and_then(|_| std::fs::create_dir_all(&dir)).and_then(|_| super::private_dir(&hist_dir())) {
        return never_ran(format!("无法准备日志目录：{e}"));
    }
    let log_name = format!("{}.log", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let log_path = format!("{dir}/{log_name}");
    let log = match std::fs::File::create(&log_path) {
        Ok(f) => f,
        Err(e) => return never_ran(format!("无法创建日志文件 {log_path}：{e}")),
    };
    let (Ok(out), Ok(errf)) = (log.try_clone(), log.try_clone()) else { return never_ran("无法打开日志文件".into()) };

    let mark = Running { pid: std::process::id(), start_ms: start, log: log_name.clone(), boot: boot_id() };
    let _ = super::write_atomic(&mark_file(id), serde_json::to_string(&mark).unwrap_or_default().as_bytes(), 0o600);

    let mut cmd;
    let mut copy = None;
    if job.kind == "url" {
        cmd = std::process::Command::new("curl");
        cmd.args(["-sS", "-L", "-m", &job.timeout_secs.to_string(), "-o", "/dev/null", "-w", "HTTP %{http_code}  %{time_total}s  %{url_effective}\\n", "--fail-with-body", job.url.trim()]);
    } else {
        // Run from a file, never through stdin: `ssh`, `ffmpeg` or `cat` in the
        // script would read the rest of it, and the task would end early as "ok".
        let file = match run_copy(&job) {
            Ok(p) => p,
            Err(e) => {
                let _ = std::fs::remove_file(&log_path);
                let _ = std::fs::remove_file(mark_file(id));
                return never_ran(format!("无法准备脚本（以用户 {} 运行）：{e}", job.user));
            }
        };
        if job.user == "root" {
            cmd = std::process::Command::new("/bin/bash");
        } else {
            cmd = std::process::Command::new("runuser");
            cmd.args(["-u", &job.user, "--", "/bin/bash"]);
        }
        cmd.arg(&file);
        copy = Some(file);
    }
    cmd.stdin(std::process::Stdio::null());
    cmd.env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", if job.user == "root" { "/root".to_string() } else { format!("/home/{}", job.user) })
        .env("LANG", "C.UTF-8")
        .env("DPPLUS_TASK_ID", id)
        .current_dir("/")
        .stdout(out)
        .stderr(errf)
        .process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = writeln!(&log, "无法启动任务：{e}");
            record(&job, start, 127, "fail", &log_name, &log_path);
            drop_copy(copy);
            return 127;
        }
    };
    let pid = child.id() as i32;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(job.timeout_secs);
    let (code, status) = loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let code = st.code().unwrap_or(128 + std::os::unix::process::ExitStatusExt::signal(&st).unwrap_or(0));
                break (code, if code == 0 { "ok" } else { "fail" });
            }
            Ok(None) => {}
            Err(_) => break (1, "fail"),
        }
        if std::time::Instant::now() >= deadline {
            // The whole group: a script's children must not outlive the timeout.
            unsafe { libc::kill(-pid, libc::SIGTERM) };
            let grace = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < grace && matches!(child.try_wait(), Ok(None)) {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            let _ = child.wait();
            let _ = writeln!(&log, "\n[dpplus] 任务超过 {} 秒未结束，已被终止", job.timeout_secs);
            break (124, "timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    };
    drop_copy(copy);
    record(&job, start, code, status, &log_name, &log_path);
    prune(&job, &dir);
    code
}

/// A copy of the task's script that only its user can read, for this one run.
/// The stored script is root's alone, and may be replaced while a run is going.
fn run_copy(job: &Job) -> std::io::Result<String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let body = std::fs::read(script_file(&job.id))?;
    std::fs::create_dir_all(RUN_DIR)?;
    std::fs::set_permissions(RUN_DIR, std::fs::Permissions::from_mode(0o711))?;
    let path = format!("{RUN_DIR}/{}-{}.sh", job.id, std::process::id());
    let _ = std::fs::remove_file(&path);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(&path)?;
    f.write_all(&body)?;
    if job.user != "root" {
        let (uid, gid) = crate::services::accounts::user_ids(&job.user).ok_or_else(|| std::io::Error::other("no such user"))?;
        std::os::unix::fs::fchown(&f, Some(uid), Some(gid))?;
    }
    Ok(path)
}

fn drop_copy(copy: Option<String>) {
    if let Some(p) = copy {
        let _ = std::fs::remove_file(p);
    }
}

fn record(job: &Job, start: i64, code: i32, status: &str, log_name: &str, log_path: &str) {
    append(job, start, code, status, log_name, super::tail_file(log_path, 2000));
    let _ = std::fs::remove_file(mark_file(&job.id));
}

// ── Runs that were cut short ────────────────────────────────────────────────

/// Left beside the history while a task runs. When the whole unit is killed (out
/// of memory, stopped, the machine went down) nobody is left to write a result;
/// this is what tells that one is missing.
#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Running {
    pid: u32,
    start_ms: i64,
    log: String,
    boot: String,
}

fn mark_file(id: &str) -> String {
    format!("{}/{id}.running", hist_dir())
}

fn boot_id() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default().trim().to_string()
}

/// Whether process `pid` is the runner of task `id`.
fn is_runner(pid: u32, id: &str) -> bool {
    let cmd = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let args: Vec<&[u8]> = cmd.split(|b| *b == 0).collect();
    args.windows(2).any(|w| w == [b"--plus-cron-run".as_slice(), id.as_bytes()])
}

fn why_cut(mark: &Running, boot: &str, result: &str) -> &'static str {
    if mark.boot != boot {
        "服务器在它运行途中重启或断电了"
    } else if result == "oom-kill" {
        "内存用尽，被系统结束了"
    } else {
        "它在运行途中被外部结束了（例如服务被停止，或服务器关机）"
    }
}

/// Write the missing result of a run that was cut short. `result` is what
/// systemd says about how the unit ended.
fn settle(job: &Job, result: &str) {
    let path = mark_file(&job.id);
    let read = || serde_json::from_str::<Running>(&std::fs::read_to_string(&path).ok()?).ok();
    let Some(mark) = read().filter(|m| !is_runner(m.pid, &job.id)) else { return };
    // It may have finished properly between the two looks. The rename decides
    // between the agent and a next run, which both come here.
    let taken = format!("{path}.{}", std::process::id());
    if read().as_ref() != Some(&mark) || std::fs::rename(&path, &taken).is_err() {
        return;
    }
    let _ = std::fs::remove_file(&taken);
    let why = format!("[dpplus] 任务没有跑完：{}", why_cut(&mark, &boot_id(), result));
    let dir = format!("{LOG_DIR}/{}", job.id);
    let log = format!("{dir}/{}", mark.log);
    if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&log) {
        let _ = writeln!(f, "\n{why}");
    }
    let tail = super::tail_file(&log, 2000);
    append(job, mark.start_ms, 137, "fail", &mark.log, if tail.is_empty() { why } else { tail });
    prune(job, &dir);
}

/// The scripts copied for runs that no longer go on: they may hold passwords.
fn drop_stale_copies() {
    let Ok(rd) = std::fs::read_dir(RUN_DIR) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some((id, pid)) = name.strip_suffix(".sh").and_then(|n| n.rsplit_once('-')) else { continue };
        if valid_id(id) && pid.parse().is_ok_and(|p| !is_runner(p, id)) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

async fn settle_all() {
    let marked: Vec<String> = std::fs::read_dir(hist_dir())
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".running").map(str::to_string)).collect())
        .unwrap_or_default();
    for id in marked.iter().filter(|id| valid_id(id)) {
        let Some(job) = load(id) else {
            let _ = std::fs::remove_file(mark_file(id));
            continue;
        };
        let result = run("systemctl", &["show", "-p", "Result", "--value", &unit(id, "service")], 20).await.unwrap_or_default();
        settle(&job, result.trim());
    }
    drop_stale_copies();
}

/// Timers written by an earlier version may mean something else by a schedule.
async fn refresh() {
    let mut changed = Vec::new();
    for job in all_jobs() {
        let Ok(cal) = to_oncalendar(&job.schedule) else { continue };
        match super::write_if_changed(&format!("{UNIT_DIR}/{}", unit(&job.id, "timer")), timer_text(&job, &cal).as_bytes(), 0o644) {
            Ok(true) => changed.push(job),
            Ok(false) => {}
            Err(e) => tracing::warn!("plus: could not update the timer of task {}: {e}", job.id),
        }
    }
    if changed.is_empty() {
        return;
    }
    let _ = run("systemctl", &["daemon-reload"], 60).await;
    for job in changed.iter().filter(|j| j.enabled) {
        let _ = run("systemctl", &["restart", &unit(&job.id, "timer")], 60).await;
    }
}

pub async fn watch_loop() {
    refresh().await;
    loop {
        settle_all().await;
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
    }
}

fn append(job: &Job, start: i64, code: i32, status: &str, log_name: &str, tail: String) {
    let end = now_ms();
    let result = RunResult {
        id: job.id.clone(),
        start_ms: start,
        end_ms: end,
        duration_ms: end - start,
        exit_code: code,
        status: status.to_string(),
        log: log_name.to_string(),
        tail,
    };
    if let Ok(line) = serde_json::to_string(&result) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(hist_file(&job.id)) {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn prune(job: &Job, dir: &str) {
    let mut logs: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.ends_with(".log")).collect())
        .unwrap_or_default();
    logs.sort();
    let keep = job.keep_runs as usize;
    if logs.len() > keep {
        for old in &logs[..logs.len() - keep] {
            let _ = std::fs::remove_file(format!("{dir}/{old}"));
        }
    }
    // Keep the history file bounded as well.
    trim_history(&hist_file(&job.id), 2 * 1024 * 1024, 1024 * 1024);
}

fn trim_history(path: &str, max: u64, keep: u64) {
    if std::fs::metadata(path).map(|m| m.len() > max).unwrap_or(false) {
        let kept = super::tail_file(path, keep);
        if !kept.is_empty() {
            let _ = super::write_atomic(path, kept.as_bytes(), 0o600);
        }
    }
}

// ── HTTP API ────────────────────────────────────────────────────────────────

/// `Id` → property value, for every loaded unit matching `pattern`.
async fn unit_props(pattern: &str, prop: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let Ok(out) = run("systemctl", &["show", pattern, "-p", "Id", "-p", prop, "--no-pager"], 30).await else {
        return map;
    };
    let (mut id, mut val) = (String::new(), String::new());
    for line in out.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            if !id.is_empty() {
                map.insert(std::mem::take(&mut id), std::mem::take(&mut val));
            }
            continue;
        }
        if let Some(v) = line.strip_prefix("Id=") {
            id = v.to_string();
        } else if let Some((_, v)) = line.split_once('=') {
            val = v.to_string();
        }
    }
    map
}

async fn list() -> Json<serde_json::Value> {
    let next = unit_props("dpplus-cron-*.timer", "NextElapseUSecRealtime").await;
    let active = unit_props("dpplus-cron-*.service", "ActiveState").await;
    let jobs: Vec<serde_json::Value> = all_jobs()
        .into_iter()
        .map(|j| {
            let running = active.get(&unit(&j.id, "service")).is_some_and(|s| s == "activating" || s == "active");
            serde_json::json!({
                "next": next.get(&unit(&j.id, "timer")).cloned().unwrap_or_default(),
                "running": running,
                "last": last_result(&j.id),
                "job": j,
            })
        })
        .collect();
    Json(serde_json::json!({ "jobs": jobs }))
}

async fn upsert(Path(id): Path<String>, Json(mut job): Json<Job>) -> Result<Json<serde_json::Value>, ApiErr> {
    job.id = id;
    job.user = job.user.trim().to_string();
    let calendars = validate(&job).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    // systemd has the last word on whether the schedule means anything.
    let mut next = String::new();
    for c in &calendars {
        match run("systemd-analyze", &["calendar", "--iterations=1", c], 20).await {
            Ok(o) => {
                if next.is_empty() {
                    next = o.lines().find_map(|l| l.trim().strip_prefix("Next elapse:").map(|v| v.trim().to_string())).unwrap_or_default();
                }
            }
            Err(e) if e.contains("无法执行") => {}
            Err(e) => return Err(err(StatusCode::BAD_REQUEST, &format!("系统不接受这个执行周期：{e}"))),
        }
    }
    let io = |e: String| err(StatusCode::UNPROCESSABLE_ENTITY, &e);
    super::write_atomic(&script_file(&job.id), job.script.replace("\r\n", "\n").as_bytes(), 0o700).map_err(io)?;
    let body = serde_json::to_string_pretty(&job).map_err(|e| io(e.to_string()))?;
    super::write_atomic(&job_file(&job.id), body.as_bytes(), 0o600).map_err(io)?;
    write_units(&job, &calendars).map_err(io)?;
    run("systemctl", &["daemon-reload"], 60).await.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
    let timer = unit(&job.id, "timer");
    let res = if job.enabled {
        run("systemctl", &["enable", "--now", &timer], 60).await.map(|_| ())
    } else {
        run("systemctl", &["disable", "--now", &timer], 60).await.map(|_| ())
    };
    res.map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("定时器未能生效：{e}")))?;
    // `enable --now` on a timer whose schedule changed keeps the old one armed.
    if job.enabled {
        let _ = run("systemctl", &["restart", &timer], 60).await;
    }
    Ok(Json(serde_json::json!({ "ok": true, "job": job, "calendar": calendars, "next": next })))
}

async fn remove(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) {
        return Err(err(StatusCode::BAD_REQUEST, "任务编号不合法"));
    }
    if load(&id).is_none() {
        return Err(err(StatusCode::NOT_FOUND, "没有这个任务"));
    }
    let _ = run("systemctl", &["disable", "--now", &unit(&id, "timer")], 60).await;
    let _ = run("systemctl", &["stop", &unit(&id, "service")], 60).await;
    for f in [
        format!("{UNIT_DIR}/{}", unit(&id, "timer")),
        format!("{UNIT_DIR}/{}", unit(&id, "service")),
        job_file(&id),
        script_file(&id),
        mark_file(&id),
        hist_file(&id),
    ] {
        let _ = std::fs::remove_file(f);
    }
    let _ = std::fs::remove_dir_all(format!("{LOG_DIR}/{id}"));
    drop_stale_copies();
    let _ = run("systemctl", &["daemon-reload"], 60).await;
    // A task whose last run failed would stay in `systemctl --failed` for good.
    let _ = run("systemctl", &["reset-failed", &unit(&id, "service")], 30).await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn run_now(Path(id): Path<String>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) || load(&id).is_none() {
        return Err(err(StatusCode::NOT_FOUND, "没有这个任务"));
    }
    run("systemctl", &["start", "--no-block", &unit(&id, "service")], 30)
        .await
        .map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &format!("启动任务失败：{e}")))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct HistQuery {
    limit: Option<usize>,
}

async fn history(Path(id): Path<String>, Query(q): Query<HistQuery>) -> Result<Json<serde_json::Value>, ApiErr> {
    if !valid_id(&id) {
        return Err(err(StatusCode::BAD_REQUEST, "任务编号不合法"));
    }
    let limit = q.limit.unwrap_or(50).min(500);
    let text = super::tail_file(&hist_file(&id), 1024 * 1024);
    let runs: Vec<RunResult> = text.lines().rev().filter_map(|l| serde_json::from_str(l).ok()).take(limit).collect();
    Ok(Json(serde_json::json!({ "runs": runs })))
}

#[derive(Deserialize)]
struct LogQuery {
    file: String,
}

async fn log(Path(id): Path<String>, Query(q): Query<LogQuery>) -> Result<Json<serde_json::Value>, ApiErr> {
    let ok = valid_id(&id) && q.file.ends_with(".log") && q.file.len() <= 40 && q.file.chars().all(|c| c.is_ascii_digit() || matches!(c, '-' | '.' | 'l' | 'o' | 'g'));
    if !ok {
        return Err(err(StatusCode::BAD_REQUEST, "日志文件名不合法"));
    }
    let path = format!("{LOG_DIR}/{id}/{}", q.file);
    if !std::path::Path::new(&path).exists() {
        return Err(err(StatusCode::NOT_FOUND, "这份日志已被清理"));
    }
    Ok(Json(serde_json::json!({ "text": super::tail_file(&path, 512 * 1024) })))
}

#[derive(Deserialize)]
struct SinceQuery {
    since: Option<i64>,
}

/// Every run that finished after `since` (ms), oldest first, for the panel's collector.
async fn results(Query(q): Query<SinceQuery>) -> Json<serde_json::Value> {
    let since = q.since.unwrap_or(0);
    let mut out: Vec<serde_json::Value> = Vec::new();
    for j in all_jobs() {
        let text = super::tail_file(&hist_file(&j.id), 256 * 1024);
        for r in text.lines().filter_map(|l| serde_json::from_str::<RunResult>(l).ok()) {
            if r.end_ms > since {
                out.push(serde_json::json!({ "name": j.name, "result": r }));
            }
        }
    }
    out.sort_by_key(|v| v["result"]["end_ms"].as_i64().unwrap_or(0));
    out.truncate(500);
    Json(serde_json::json!({ "results": out, "now": now_ms() }))
}

#[derive(Deserialize)]
struct CheckBody {
    schedule: String,
}

async fn check(Json(b): Json<CheckBody>) -> Result<Json<serde_json::Value>, ApiErr> {
    let calendars = to_oncalendar(&b.schedule).map_err(|e| err(StatusCode::BAD_REQUEST, &e))?;
    let mut next = Vec::new();
    for c in &calendars {
        if let Ok(o) = run("systemd-analyze", &["calendar", "--iterations=3", c], 20).await {
            for l in o.lines() {
                let l = l.trim();
                if let Some(v) = l.strip_prefix("Next elapse:").or_else(|| l.strip_prefix("Iter. #2:")).or_else(|| l.strip_prefix("Iter. #3:")) {
                    next.push(v.trim().to_string());
                }
            }
        }
    }
    Ok(Json(serde_json::json!({ "calendar": calendars, "next": next })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/cron", get(list))
        .route("/plus/cron/check", post(check))
        .route("/plus/cron/results", get(results))
        .route("/plus/cron/{id}", axum::routing::put(upsert).delete(remove))
        .route("/plus/cron/{id}/run", post(run_now))
        .route("/plus/cron/{id}/history", get(history))
        .route("/plus/cron/{id}/log", get(log))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cal(e: &str) -> Vec<String> {
        to_oncalendar(e).unwrap_or_else(|x| panic!("{e}: {x}"))
    }

    #[test]
    fn common_schedules_translate() {
        assert_eq!(cal("*/5 * * * *"), vec!["*-*-* *:0/5:00"]);
        assert_eq!(cal("0 3 * * *"), vec!["*-*-* 3:0:00"]);
        assert_eq!(cal("30 2 1 * *"), vec!["*-*-1 2:30:00"]);
        assert_eq!(cal("0 0 * * 0"), vec!["Sun *-*-* 0:0:00"]);
        assert_eq!(cal("0 9-18/3 * * 1-5"), vec!["Mon,Tue,Wed,Thu,Fri *-*-* 9..18/3:0:00"]);
        assert_eq!(cal("15,45 */2 * 1,7 *"), vec!["*-1,7-* 0/2:15,45:00"]);
        assert_eq!(cal("0 0 * jan sun"), vec!["Sun *-1-* 0:0:00"]);
        assert_eq!(cal("5 4 * * 7"), vec!["Sun *-*-* 4:5:00"]);
        assert_eq!(cal("@daily"), vec!["*-*-* 00:00:00"]);
    }

    #[test]
    fn day_of_month_and_weekday_together_mean_either() {
        assert_eq!(cal("0 4 1 * 1"), vec!["Mon *-*-* 4:0:00", "*-*-1 4:0:00"]);
        assert_eq!(cal("0 4 1 * 0-6"), vec!["*-*-* 4:0:00"]);
    }

    #[test]
    fn a_day_field_that_begins_with_a_star_limits_the_other() {
        assert_eq!(cal("0 3 */2 * 1"), vec!["Mon *-*-1/2 3:0:00"]);
        assert_eq!(cal("0 3 1 * */3"), vec!["Sun,Wed,Sat *-*-1 3:0:00"]);
        assert_eq!(cal("0 3 1 * */1"), vec!["*-*-1 3:0:00"]);
    }

    #[test]
    fn a_run_that_was_cut_short_is_told_from_one_that_goes_on() {
        assert!(!is_runner(std::process::id(), "a1b2c3d4") && !is_runner(u32::MAX, "a1b2c3d4"));
        let m = Running { pid: 1, start_ms: 0, log: String::new(), boot: "a".into() };
        assert!(why_cut(&m, "b", "oom-kill").contains("重启"));
        assert!(why_cut(&m, "a", "oom-kill").contains("内存用尽"));
        assert!(why_cut(&m, "a", "").contains("外部结束"));
    }

    #[test]
    fn nonsense_is_refused() {
        for bad in ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "*/0 * * * *", "a b c d e", "5-1 * * * *"] {
            assert!(to_oncalendar(bad).is_err(), "{bad} was accepted");
        }
    }

    #[test]
    fn a_long_history_is_cut_to_whole_lines_wherever_the_cut_falls() {
        let p = std::env::temp_dir().join(format!("dpplus-hist-{}.jsonl", std::process::id()));
        let path = p.to_str().unwrap();
        for extra in 0..6 {
            // Three-byte characters, so that most cuts land inside one.
            let text: String = (0..200).map(|i| format!("{{\"n\":{i},\"tail\":\"备份完成{}\"}}\n", "x".repeat(extra))).collect();
            std::fs::write(&p, &text).unwrap();
            trim_history(path, 4000, 2000 + extra as u64);
            let left = std::fs::read_to_string(&p).unwrap();
            assert!(left.len() > 1500 && left.len() < 2100 && text.ends_with(&left) && left.starts_with("{\"n\""), "{extra}: {left}");
        }
        std::fs::remove_file(&p).unwrap();
    }

    #[test]
    fn ids_cannot_escape_their_directory() {
        assert!(valid_id("a1b2c3d4"));
        for bad in ["", "abc", "../../etc", "ABCDEFGH", "a b c d e f", "abcdef.timer"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }
}
