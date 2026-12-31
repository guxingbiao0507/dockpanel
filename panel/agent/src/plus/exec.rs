//! One command, or one file, for this machine — as part of a batch the panel
//! sends to several.
//!
//! The panel's terminal is one machine at a time. Rotating a config file on
//! twelve nodes, or restarting a service on all of them, is the same thing done
//! twelve times; the panel fans it out and each agent does its part here.
//!
//! Both run as root and are reachable only with the agent's token, like the
//! terminal. The panel records who sent what where.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::{http::StatusCode, routing::post, Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::routes::AppState;

/// A command may run this long at most; longer jobs belong in a scheduled task.
const SECS_MAX: u64 = 1800;
/// As much output as is sent back per machine.
const OUTPUT_KEEP: usize = 20_000;
/// The largest file one request may carry.
pub const FILE_MAX: usize = 1024 * 1024;

#[derive(Deserialize)]
struct Exec {
    script: String,
    #[serde(default)]
    timeout_secs: u64,
    #[serde(default)]
    env: std::collections::BTreeMap<String, String>,
    /// What the panel will call this command by when it wants it stopped.
    #[serde(default)]
    key: String,
}

/// The commands under way that can be stopped, by the panel's name for them.
static LIVE: Mutex<Option<HashMap<String, Arc<tokio::sync::Notify>>>> = Mutex::new(None);

/// A line in [`LIVE`], gone when the command is — however its request ends.
struct Listed(String, Arc<tokio::sync::Notify>);

impl Listed {
    fn new(key: &str) -> Option<Self> {
        if key.is_empty() || key.len() > 100 {
            return None;
        }
        let bell = Arc::new(tokio::sync::Notify::new());
        LIVE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(key.to_string(), bell.clone());
        Some(Self(key.to_string(), bell))
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        if let Some(live) = LIVE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            live.remove(&self.0);
        }
    }
}

/// Whether a command by that name was under way; it has been told to stop then.
pub fn stop_named(key: &str) -> bool {
    match LIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|l| l.get(key)) {
        Some(bell) => {
            bell.notify_one();
            true
        }
        None => false,
    }
}

#[derive(Deserialize)]
struct Stop {
    key: String,
}

async fn stop(Json(body): Json<Stop>) -> Json<Value> {
    Json(json!({ "found": stop_named(&body.key) }))
}

/// A name a shell variable may have, and not one that changes how bash starts.
pub fn env_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && !matches!(name, "PATH" | "HOME" | "LANG" | "IFS" | "ENV" | "BASH_ENV" | "SHELLOPTS" | "BASHOPTS" | "PS4" | "LD_PRELOAD" | "LD_LIBRARY_PATH")
}

async fn exec(Json(body): Json<Exec>) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if body.script.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(json!({ "error": "没有要执行的命令" }))));
    }
    if let Some(bad) = body.env.keys().find(|k| !env_name_ok(k)) {
        return Err((StatusCode::BAD_REQUEST, Json(json!({ "error": format!("变量名 {bad} 不能用") }))));
    }
    let secs = if body.timeout_secs == 0 { 60 } else { body.timeout_secs.min(SECS_MAX) };
    let env: Vec<(String, String)> = body.env.into_iter().collect();
    let listed = Listed::new(&body.key);
    Ok(Json(super::probe::run_with(&body.script, &[], secs, &env, OUTPUT_KEEP, listed.as_ref().map(|l| l.1.as_ref())).await))
}

#[derive(Deserialize)]
struct PutFile {
    path: String,
    /// Base64 of the file's bytes.
    content: String,
    /// Octal, as chmod takes it. Empty: 644.
    #[serde(default)]
    mode: String,
    /// `user` or `user:group`. Empty: root.
    #[serde(default)]
    owner: String,
}

/// Where a file may be put: an absolute path with no `..`, not a directory by
/// its spelling, and not one of the files a wrong byte in which locks everybody
/// out or hands the machine over — those are edited by hand, on purpose.
pub fn target(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path.trim());
    if !p.is_absolute() || path.trim().ends_with('/') {
        return Err("路径要写完整，从 / 开始，并且是一个文件".into());
    }
    // By the spelling as well: `components()` drops a `.` in the middle without a word.
    if p.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) || path.split('/').any(|seg| seg == "." || seg == "..") {
        return Err("路径里不能有 . 或 ..".into());
    }
    // One slash where two were typed: `/etc//passwd` is `/etc/passwd`.
    let p: PathBuf = p.components().collect();
    let s = p.to_string_lossy();
    if EXACT.contains(&s.as_ref()) || UNDER.iter().any(|d| s.starts_with(d)) || s.ends_with(KEYS) {
        return Err(format!("{s} 不通过批量分发来写：写错一个字就可能登不上或让出整台机器，请登录后手工改"));
    }
    Ok(p)
}

const EXACT: [&str; 6] = ["/etc/passwd", "/etc/shadow", "/etc/group", "/etc/gshadow", "/etc/sudoers", "/etc/ssh/sshd_config"];
const UNDER: [&str; 6] = ["/proc/", "/sys/", "/dev/", "/etc/sudoers.d/", "/etc/dockpanel/", "/boot/"];
const KEYS: &str = "/.ssh/authorized_keys";

/// The same list as a pattern of the shell's `case`, for the place a path really leads to.
fn refused_pattern() -> String {
    EXACT.iter().map(|e| e.to_string()).chain(UNDER.iter().map(|u| format!("{u}*"))).chain([format!("*{KEYS}")]).collect::<Vec<_>>().join("|")
}

/// An octal mode out of what was typed, without the bits that make a file run as its owner.
pub fn mode_of(text: &str) -> Result<u32, String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(0o644);
    }
    match u32::from_str_radix(text, 8) {
        Ok(m) if m <= 0o777 => Ok(m),
        _ => Err("权限要写成三位八进制数，比如 644 或 755".into()),
    }
}

fn owner_ok(owner: &str) -> bool {
    owner.len() <= 65 && owner.split(':').count() <= 2 && owner.split(':').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.') && !p.starts_with('-'))
}

/// Puts `$1` at `$2` with mode `$3` and owner `$4`: written beside the target
/// and renamed, so that nobody reads half a file. Run by [`super::probe::run_with`],
/// outside the agent's sandbox — the agent itself may write in few places. The
/// directory is resolved there too: a link to `/etc` is `/etc`, and the sandbox
/// would hide half the links from the agent. `@REFUSED@` is [`refused_pattern`].
const PUT_SCRIPT: &str = r#"set -eu
src=$1; dst=$2; mode=$3; owner=$4
dir=$(realpath -m -- "$(dirname -- "$dst")")
dst="${dir%/}/$(basename -- "$dst")"
case "$dst" in @REFUSED@) echo "$dst 不通过批量分发来写：写错一个字就可能登不上或让出整台机器，请登录后手工改"; exit 1;; esac
if [ -d "$dst" ]; then echo "$dst 是一个目录"; exit 1; fi
was=已新建; [ -e "$dst" ] && was=已覆盖
mkdir -p -- "$dir" || { echo "建不了目录 $dir"; exit 1; }
tmp="$dir/.$(basename -- "$dst").dpplus-$$"
trap 'rm -f -- "$tmp"' EXIT
cp -- "$src" "$tmp"
chmod -- "$mode" "$tmp"
if [ -n "$owner" ]; then chown -- "$owner" "$tmp" 2>/dev/null || { echo "改不了属主 $owner（这台机器上有这个用户吗）"; exit 1; }; fi
mv -f -- "$tmp" "$dst"
trap - EXIT
echo "$was $dst，$(stat -c %s -- "$dst") 字节，权限 $mode${owner:+，属主 $owner}"
"#;

async fn put(body: PutFile) -> Result<Value, String> {
    let path = target(&body.path)?;
    let mode = mode_of(&body.mode)?;
    let owner = body.owner.trim().to_string();
    if !owner.is_empty() && !owner_ok(&owner) {
        return Err("属主写成 用户 或 用户:组".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(body.content.trim()).map_err(|_| "文件内容不是有效的 base64".to_string())?;
    if bytes.len() > FILE_MAX {
        return Err("文件超过 1 MB，请用别的办法传（比如让节点自己下载）".into());
    }
    let staged = if std::env::var_os("INVOCATION_ID").is_some() {
        super::probe::stage(&bytes, "bin")?
    } else {
        // No systemd, no agent directories to count on either (a test, a container).
        let p = std::env::temp_dir().join(format!("dpplus-put-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()));
        std::fs::write(&p, &bytes).map_err(|e| format!("写不了暂存文件：{e}"))?;
        p.to_string_lossy().into_owned()
    };
    let out = super::probe::run_with(&PUT_SCRIPT.replace("@REFUSED@", &refused_pattern()), &[&staged, &path.to_string_lossy(), &format!("{mode:o}"), &owner], 60, &[], 2000, None).await;
    let _ = std::fs::remove_file(&staged);
    Ok(out)
}

async fn put_file(Json(body): Json<PutFile>) -> Json<Value> {
    match put(body).await {
        Ok(v) => Json(v),
        Err(e) => Json(json!({ "ok": false, "code": 1, "ms": 0, "output": e })),
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/plus/exec", post(exec))
        .route("/plus/exec/stop", post(stop))
        .route("/plus/exec/file", post(put_file).layer(axum::extract::DefaultBodyLimit::max(2 * 1024 * 1024)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn a_file_goes_to_a_full_path_and_never_to_the_files_that_lock_people_out() {
        assert!(target("/opt/app/config.yml").is_ok());
        assert!(target(" /etc/nginx/conf.d/up.conf ").is_ok());
        for bad in ["relative/file", "/opt/app/", "/opt/../etc/passwd", "/opt/./x", "/etc//passwd", "//etc/shadow", "/etc/sudoers.d//ops", "/etc/passwd", "/etc/shadow", "/etc/sudoers", "/etc/sudoers.d/ops", "/etc/ssh/sshd_config", "/root/.ssh/authorized_keys", "/home/dev/.ssh/authorized_keys", "/proc/sys/kernel/x", "/etc/dockpanel/agent.token", "/boot/grub/grub.cfg"] {
            assert!(target(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_mode_is_three_octal_digits_and_never_setuid() {
        assert_eq!(mode_of(""), Ok(0o644));
        assert_eq!(mode_of(" 755 "), Ok(0o755));
        assert_eq!(mode_of("600"), Ok(0o600));
        assert!(mode_of("4755").is_err());
        assert!(mode_of("rwx").is_err());
        assert!(mode_of("888").is_err());
    }

    #[test]
    fn variables_have_shell_names_and_do_not_replace_the_ones_bash_starts_with() {
        assert!(env_name_ok("RELEASE_VERSION") && env_name_ok("APP_2"));
        for bad in ["", "lower", "2FAST", "A-B", "PATH", "LD_PRELOAD", "BASH_ENV", "IFS", "A B"] {
            assert!(!env_name_ok(bad), "{bad}");
        }
        assert!(owner_ok("www") && owner_ok("www:www") && owner_ok("deploy.bot:app-1"));
        assert!(!owner_ok("-R") && !owner_ok("a:b:c") && !owner_ok("a b") && !owner_ok(":x"));
    }

    #[tokio::test]
    async fn a_file_is_written_whole_with_its_mode_and_replaced_in_place() {
        let dir = std::env::temp_dir().join(format!("dpplus-exec-{}", std::process::id()));
        let path = dir.join("sub/app.conf");
        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        let first = put(PutFile { path: path.to_string_lossy().into(), content: b64("a=1\n"), mode: "600".into(), owner: String::new() }).await.unwrap();
        assert!(first["ok"].as_bool() == Some(true) && first["output"].as_str().unwrap().contains("已新建"), "{first}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a=1\n");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let again = put(PutFile { path: path.to_string_lossy().into(), content: b64("a=2\n"), mode: String::new(), owner: String::new() }).await.unwrap();
        assert!(again["output"].as_str().unwrap().contains("已覆盖") && again["output"].as_str().unwrap().contains("权限 644"), "{again}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a=2\n");
        // Nothing is left beside it.
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        // A directory is not replaced by a file, and a user that does not exist is said so.
        let onto_dir = put(PutFile { path: dir.join("sub").to_string_lossy().into(), content: b64("x"), mode: String::new(), owner: String::new() }).await.unwrap();
        assert!(onto_dir["ok"].as_bool() == Some(false) && onto_dir["output"].as_str().unwrap().contains("是一个目录"), "{onto_dir}");
        let nobody = put(PutFile { path: path.to_string_lossy().into(), content: b64("a=3\n"), mode: String::new(), owner: "dpplus-no-such-user".into() }).await.unwrap();
        assert!(nobody["ok"].as_bool() == Some(false) && nobody["output"].as_str().unwrap().contains("改不了属主"), "{nobody}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a=2\n");
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        // A link in the way is followed before the list is asked.
        std::os::unix::fs::symlink("/etc/sudoers.d", dir.join("link")).unwrap();
        let through = put(PutFile { path: dir.join("link/dpplus-unit-test").to_string_lossy().into(), content: b64("x"), mode: String::new(), owner: String::new() }).await.unwrap();
        assert!(through["ok"].as_bool() == Some(false) && through["output"].as_str().unwrap().contains("手工改"), "{through}");
        assert!(put(PutFile { path: path.to_string_lossy().into(), content: "***".into(), mode: String::new(), owner: String::new() }).await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_command_is_stopped_by_its_name_and_leaves_no_name_behind() {
        assert!(!stop_named("unit-stop"));
        let work = tokio::spawn(exec(Json(Exec { script: "echo begun; sleep 20".into(), timeout_secs: 20, env: Default::default(), key: "unit-stop".into() })));
        for _ in 0..50 {
            if stop_named("unit-stop") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let out = work.await.unwrap().unwrap().0;
        assert!(out["stopped"].as_bool() == Some(true) && out["ms"].as_u64().unwrap() < 5000, "{out}");
        assert!(!stop_named("unit-stop"));
    }

    #[tokio::test]
    async fn a_command_gets_its_variables_and_its_time_limit() {
        let out = crate::plus::probe::run("echo $RELEASE_VERSION on $RELEASE_NODE", 10, &[("RELEASE_VERSION".into(), "v1.4".into()), ("RELEASE_NODE".into(), "web-1".into())], 100).await;
        assert_eq!((out["ok"].as_bool(), out["output"].as_str()), (Some(true), Some("v1.4 on web-1")));
        let slow = crate::plus::probe::run("sleep 20", 1, &[], 100).await;
        assert_eq!((slow["ok"].as_bool(), slow["code"].as_i64()), (Some(false), Some(124)));
    }
}
