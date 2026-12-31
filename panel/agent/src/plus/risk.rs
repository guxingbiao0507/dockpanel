//! Risk check of the machine itself: the settings and changes an intruder, or a
//! careless hand, leaves behind. Upstream's scan looks at sites, containers and
//! open ports; this looks at how one logs in to the box and what changed there.
//!
//! Everything here only reads. Two kinds of findings:
//!
//! * a state that is risky as it stands (root may log in with a password, an
//!   account without one, a database port open to every network…);
//! * a change since the state the admin last accepted (a new login key, a new
//!   account with a shell, a changed crontab or sudoers file). The first check
//!   records the state; `POST /plus/risk/ack` accepts the present one.

use std::collections::BTreeMap;

use axum::{
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{err, run, write_atomic, ApiErr, VAR};
use crate::routes::AppState;
use crate::safe_cmd::safe_command_unsandboxed;
use crate::services::security;

fn baseline_path() -> String {
    format!("{VAR}/risk-baseline.json")
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Item {
    pub key: String,
    /// `critical`, `warning` or `info`.
    pub severity: &'static str,
    pub title: String,
    pub detail: String,
    pub advice: String,
    /// A change against the accepted state: goes away when that is accepted.
    pub change: bool,
}

fn item(key: &str, severity: &'static str, title: &str, detail: impl Into<String>, advice: &str) -> Item {
    Item { key: key.into(), severity, title: title.into(), detail: detail.into(), advice: advice.into(), change: false }
}

/// What is compared from check to check.
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct State {
    pub at: String,
    /// `path type fingerprint comment`
    pub keys: Vec<String>,
    /// Accounts that can log in: `name:uid`.
    pub logins: Vec<String>,
    /// File → sha256.
    pub cron: BTreeMap<String, String>,
    pub sudoers: BTreeMap<String, String>,
}

// ── Reading the machine ─────────────────────────────────────────────────

/// `sshd -T`, the settings sshd really runs with, as lower-case `key → value`.
/// Falls back on reading the files when sshd will not say.
async fn sshd_settings() -> Option<BTreeMap<String, String>> {
    if !std::path::Path::new("/etc/ssh/sshd_config").is_file() {
        return None;
    }
    if let Ok(out) = run("sshd", &["-T"], 15).await {
        let map = parse_sshd(&out);
        if map.contains_key("passwordauthentication") {
            return Some(map);
        }
    }
    let (port, password, root) = security::parse_ssh_config().await;
    let mut map = BTreeMap::new();
    map.insert("port".into(), port.to_string());
    map.insert("passwordauthentication".into(), if password { "yes" } else { "no" }.into());
    map.insert("permitrootlogin".into(), if root { "yes" } else { "no" }.into());
    Some(map)
}

fn parse_sshd(text: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        if let Some((k, v)) = line.trim().split_once(char::is_whitespace) {
            map.entry(k.to_ascii_lowercase()).or_insert_with(|| v.trim().to_ascii_lowercase());
        }
    }
    map
}

fn ssh_items(s: &BTreeMap<String, String>) -> Vec<Item> {
    let is = |k: &str, v: &str| s.get(k).is_some_and(|x| x == v);
    let mut out = Vec::new();
    if is("permitemptypasswords", "yes") {
        out.push(item("ssh_empty_password", "critical", "SSH 允许空密码登录", "sshd 的 PermitEmptyPasswords 是 yes：没有密码的账号可以直接登录。", "把 /etc/ssh/sshd_config 里的 PermitEmptyPasswords 改成 no，然后重载 sshd。"));
    }
    let password = is("passwordauthentication", "yes");
    if password && is("permitrootlogin", "yes") {
        out.push(item("ssh_root_password", "critical", "root 可以用密码通过 SSH 登录", "PermitRootLogin 是 yes，同时开着密码登录：这是被暴力破解最多的入口。", "改用密钥登录：在「安全」页关闭 SSH 密码登录，或把 PermitRootLogin 设为 prohibit-password。先确认密钥能登录再关。"));
    } else if password {
        out.push(item("ssh_password", "warning", "SSH 开着密码登录", "PasswordAuthentication 是 yes：账号密码可以被反复猜。", "确认密钥能登录后，在「安全」页关闭 SSH 密码登录。"));
    }
    out
}

/// `(name, uid, shell)` of every line in a passwd file.
fn parse_passwd(text: &str) -> Vec<(String, u32, String)> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(':').collect();
            (f.len() >= 7 && !l.starts_with('#')).then(|| Some((f[0].to_string(), f[2].parse().ok()?, f[6].trim().to_string())))?
        })
        .collect()
}

fn can_log_in(shell: &str) -> bool {
    !(shell.is_empty() || shell.ends_with("/nologin") || shell.ends_with("/false") || shell.ends_with("/sync") || shell.ends_with("/shutdown") || shell.ends_with("/halt"))
}

/// Accounts whose password field in a shadow file is empty.
fn empty_passwords(shadow: &str) -> Vec<String> {
    shadow.lines().filter_map(|l| l.split_once(':')).filter(|(_, rest)| rest.starts_with(':') || rest.is_empty()).map(|(name, _)| name.to_string()).collect()
}

fn account_items(passwd: &[(String, u32, String)], shadow: &str) -> Vec<Item> {
    let mut out = Vec::new();
    let extra_root: Vec<&str> = passwd.iter().filter(|(n, uid, _)| *uid == 0 && n != "root").map(|(n, _, _)| n.as_str()).collect();
    if !extra_root.is_empty() {
        out.push(item("uid0", "critical", "除 root 外还有 UID 为 0 的账号", format!("这些账号和 root 权限完全相同：{}", extra_root.join("、")), "正常的系统不会有。确认不是自己建的就立即删除，并当作已被入侵来排查。"));
    }
    let able: Vec<&str> = passwd.iter().filter(|(_, _, sh)| can_log_in(sh)).map(|(n, _, _)| n.as_str()).collect();
    let empty: Vec<String> = empty_passwords(shadow).into_iter().filter(|n| able.contains(&n.as_str())).collect();
    if !empty.is_empty() {
        out.push(item("empty_password", "critical", "有可登录的账号没有密码", format!("账号：{}", empty.join("、")), "给它设密码（passwd 账号名），或者锁定它（passwd -l 账号名）。"));
    }
    out
}

/// Ports that should not be reachable from every network.
const RISKY_PORTS: &[(u16, &str, &str)] = &[
    (2375, "Docker API（未加密）", "critical"),
    (23, "Telnet", "critical"),
    (3306, "MySQL / MariaDB", "warning"),
    (5432, "PostgreSQL", "warning"),
    (6379, "Redis", "warning"),
    (27017, "MongoDB", "warning"),
    (9200, "Elasticsearch", "warning"),
    (11211, "Memcached", "warning"),
    (5900, "VNC", "warning"),
    (2049, "NFS", "warning"),
];

/// Ports from `ss -H -lnt` that listen on every address.
fn open_to_all(ss: &str) -> Vec<u16> {
    let mut ports: Vec<u16> = ss
        .lines()
        .filter_map(|l| l.split_whitespace().nth(3))
        .filter_map(|local| {
            let (addr, port) = local.rsplit_once(':')?;
            let addr = addr.split('%').next().unwrap_or(addr);
            ["0.0.0.0", "*", "[::]", "::"].contains(&addr).then(|| port.parse().ok())?
        })
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

fn port_items(ports: &[u16]) -> Vec<Item> {
    let hit: Vec<&(u16, &str, &str)> = RISKY_PORTS.iter().filter(|(p, _, _)| ports.contains(p)).collect();
    if hit.is_empty() {
        return Vec::new();
    }
    let severity = if hit.iter().any(|(_, _, s)| *s == "critical") { "critical" } else { "warning" };
    let list = hit.iter().map(|(p, name, _)| format!("{p}（{name}）")).collect::<Vec<_>>().join("、");
    vec![item("open_ports", severity, "数据库或管理端口对所有网卡监听", format!("正在所有地址上监听：{list}。Docker 发布的端口不受 ufw 限制。"), "不需要外网访问的，改成只监听 127.0.0.1（Docker 写成 127.0.0.1:端口:端口），或在云厂商安全组里拦掉。")]
}

/// One line of an authorized_keys file, as `type fingerprint comment`.
fn key_line(line: &str) -> Option<String> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    // Options may come first (`command="…" ssh-ed25519 AAAA… name`): the key is
    // the field after the one that names its type.
    let fields: Vec<&str> = line.split_whitespace().collect();
    let at = fields.iter().position(|f| f.starts_with("ssh-") || f.starts_with("ecdsa-") || f.starts_with("sk-"))?;
    let blob = fields.get(at + 1)?;
    let print = hex::encode(&Sha256::digest(blob.as_bytes())[..8]);
    let comment: String = fields[at + 2..].join(" ").chars().filter(|c| !c.is_control()).take(60).collect();
    let forced = if at > 0 { "（带限制选项）" } else { "" };
    Some(format!("{} {print} {comment}{forced}", fields[at]).trim().to_string())
}

/// The output of [`KEYS_SCRIPT`]: `@@ path` lines, each followed by that file.
fn parse_keys(out: &str) -> Vec<String> {
    let (mut path, mut keys) = (String::new(), Vec::new());
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("@@ ") {
            path = p.trim().to_string();
        } else if let Some(k) = key_line(line) {
            keys.push(format!("{path} {k}"));
        }
    }
    keys.sort();
    keys.dedup();
    keys
}

/// Home directories are out of the agent's reach (`ProtectHome`), so the files
/// are read by a command outside its sandbox. The text is fixed: nothing from a
/// request ends up in it.
///
/// The homes are the ones the accounts really have (`/etc/passwd`), not only
/// `/root` and `/home/*`: a service account that can log in keeps its keys
/// under `/var/lib/…` or `/opt/…`. `/home/*` stays in for accounts that come
/// from a directory service and are not in the file.
const KEYS_SCRIPT: &str = r#"{ cut -d: -f6 /etc/passwd; ls -d /root /home/* 2>/dev/null; } | sort -u | while IFS= read -r h; do case "$h" in /|/dev*|/proc*|/sys*|/nonexistent|"") continue;; esac; for f in "$h/.ssh/authorized_keys" "$h/.ssh/authorized_keys2"; do if [ -f "$f" ]; then echo "@@ $f"; head -c 200000 "$f"; echo; fi; done; done"#;

async fn login_keys() -> Result<Vec<String>, String> {
    let work = async { safe_command_unsandboxed("sh", &[]).args(["-c", KEYS_SCRIPT]).output().await };
    match tokio::time::timeout(std::time::Duration::from_secs(30), work).await {
        Err(_) => Err("读取登录公钥超时".into()),
        Ok(Err(e)) => Err(format!("读不到登录公钥：{e}")),
        Ok(Ok(o)) if o.status.success() => Ok(parse_keys(&String::from_utf8_lossy(&o.stdout))),
        Ok(Ok(o)) => Err(format!("读不到登录公钥：{}", String::from_utf8_lossy(&o.stderr).trim())),
    }
}

/// sha256 of every regular file in these places (a place may be a file).
fn hashes(places: &[&str]) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let mut add = |p: &std::path::Path| {
        if let Ok(bytes) = std::fs::read(p) {
            map.insert(p.to_string_lossy().into_owned(), hex::encode(&Sha256::digest(&bytes)[..12]));
        }
    };
    for place in places {
        let p = std::path::Path::new(place);
        if p.is_file() {
            add(p);
        } else if let Ok(dir) = std::fs::read_dir(p) {
            let mut inside: Vec<_> = dir.flatten().map(|e| e.path()).filter(|f| f.is_file()).collect();
            inside.sort();
            inside.truncate(500);
            inside.iter().for_each(|f| add(f));
        }
    }
    map
}

/// What differs between the accepted state and the present one.
fn changes(was: &State, now: &State) -> Vec<Item> {
    let mut out = Vec::new();
    let since = if was.at.is_empty() { String::new() } else { format!("（对比 {} 确认过的状态）", was.at) };
    let new_keys: Vec<&String> = now.keys.iter().filter(|k| !was.keys.contains(k)).collect();
    if !new_keys.is_empty() {
        let list = new_keys.iter().map(|k| format!("· {k}")).collect::<Vec<_>>().join("\n");
        out.push(Item { change: true, ..item("new_keys", "critical", &format!("新增了 {} 个 SSH 登录公钥", new_keys.len()), format!("{list}\n{since}"), "持有对应私钥的人可以直接登录这台机器。是自己加的就点「确认为正常」；不是的话立刻从 authorized_keys 里删掉，并排查是谁加的。") });
    }
    let new_logins: Vec<&String> = now.logins.iter().filter(|k| !was.logins.contains(k)).collect();
    if !new_logins.is_empty() {
        out.push(Item { change: true, ..item("new_logins", "warning", &format!("新增了 {} 个可登录的账号", new_logins.len()), format!("{}{since}", new_logins.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("、")), "确认是自己或面板建的账号；不认识的账号先锁定（passwd -l）再排查。") });
    }
    for (key, title, was, now, advice) in [
        ("cron_changed", "系统计划任务有变动", &was.cron, &now.cron, "计划任务是常见的后门位置。核对列出的文件；是自己或面板改的就点「确认为正常」。"),
        ("sudoers_changed", "sudo 授权文件有变动", &was.sudoers, &now.sudoers, "核对列出的文件里有没有不认识的授权（尤其是 NOPASSWD）。是自己改的就点「确认为正常」。"),
    ] {
        let mut diff: Vec<String> = now.iter().filter(|(f, h)| was.get(*f) != Some(*h)).map(|(f, _)| if was.contains_key(f) { format!("· {f}（内容变了）") } else { format!("· {f}（新增）") }).collect();
        diff.extend(was.keys().filter(|f| !now.contains_key(*f)).map(|f| format!("· {f}（已删除）")));
        if !diff.is_empty() {
            out.push(Item { change: true, ..item(key, "warning", title, format!("{}\n{since}", diff.join("\n")), advice) });
        }
    }
    out
}

async fn present() -> (State, Vec<Item>) {
    let mut notes = Vec::new();
    let keys = match login_keys().await {
        Ok(k) => k,
        Err(e) => {
            notes.push(item("keys_unreadable", "info", "没能检查 SSH 登录公钥", e, "节点代理读不到各账号的 authorized_keys，这一项这次没有检查。"));
            Vec::new()
        }
    };
    let passwd = parse_passwd(&std::fs::read_to_string("/etc/passwd").unwrap_or_default());
    let mut logins: Vec<String> = passwd.iter().filter(|(_, _, sh)| can_log_in(sh)).map(|(n, uid, _)| format!("{n}:{uid}")).collect();
    logins.sort();
    let state = State {
        at: chrono::Local::now().format("%Y-%m-%d %H:%M").to_string(),
        keys,
        logins,
        cron: hashes(&["/etc/crontab", "/etc/cron.d", "/var/spool/cron", "/var/spool/cron/crontabs"]),
        sudoers: hashes(&["/etc/sudoers", "/etc/sudoers.d"]),
    };
    (state, notes)
}

/// Names the state that was looked at, whenever that was: accepting says which
/// state is meant, and a state that moved on in between is not accepted unseen.
fn state_id(state: &State) -> String {
    let what = State { at: String::new(), ..state.clone() };
    hex::encode(&Sha256::digest(serde_json::to_vec(&what).unwrap_or_default())[..16])
}

fn load_baseline() -> Option<State> {
    serde_json::from_str(&std::fs::read_to_string(baseline_path()).ok()?).ok()
}

fn save_baseline(state: &State) -> Result<(), String> {
    std::fs::create_dir_all(VAR).map_err(|e| format!("无法创建 {VAR}：{e}"))?;
    write_atomic(&baseline_path(), serde_json::to_string_pretty(state).unwrap_or_default().as_bytes(), 0o600)
}

/// Package names out of `dnf updateinfo list security`: lines of
/// `ADVISORY  severity/Sec.  name-version-release.arch`.
fn rpm_security(list: &str) -> Vec<String> {
    let mut names: Vec<String> = list
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            (f.len() == 3 && f[1].to_ascii_lowercase().contains("sec")).then(|| {
                // name-version-release.arch: the name is what is left of the last two dashes.
                let nvr = f[2];
                let cut = nvr.rmatch_indices('-').nth(1).map(|(i, _)| i).unwrap_or(nvr.len());
                nvr[..cut].to_string()
            })
        })
        .collect();
    names.sort();
    names.dedup();
    names
}

async fn update_items() -> Vec<Item> {
    let mut out = Vec::new();
    // Reads the lists apt already has; it does not fetch anything.
    if std::path::Path::new("/usr/bin/apt").exists() {
        if let Ok(list) = run("apt", &["list", "--upgradable"], 40).await {
            let security: Vec<&str> = list.lines().filter(|l| l.contains("upgradable from:") && l.split('/').nth(1).is_some_and(|r| r.split_whitespace().next().is_some_and(|repo| repo.contains("-security")))).filter_map(|l| l.split('/').next()).collect();
            if !security.is_empty() {
                let shown = security.iter().take(12).copied().collect::<Vec<_>>().join("、");
                let more = if security.len() > 12 { format!(" 等 {} 个", security.len()) } else { String::new() };
                out.push(item("security_updates", "warning", &format!("有 {} 个安全更新没有安装", security.len()), format!("{shown}{more}"), "在「系统 → 更新」里安装，或执行 apt upgrade。"));
            }
        }
    }
    // dnf / yum: what the metadata already downloaded says (`-C`), nothing is fetched.
    else if let Some(tool) = ["/usr/bin/dnf", "/usr/bin/yum"].iter().find(|t| std::path::Path::new(t).exists()) {
        if let Ok(list) = run(tool, &["-C", "-q", "updateinfo", "list", "security"], 60).await {
            let security = rpm_security(&list);
            if !security.is_empty() {
                let shown = security.iter().take(12).cloned().collect::<Vec<_>>().join("、");
                let more = if security.len() > 12 { format!(" 等 {} 个", security.len()) } else { String::new() };
                out.push(item("security_updates", "warning", &format!("有 {} 个安全更新没有安装", security.len()), format!("{shown}{more}"), "在「系统 → 更新」里安装，或执行 dnf upgrade --security。"));
            }
        }
    }
    if std::path::Path::new("/var/run/reboot-required").exists() {
        out.push(item("reboot_required", "info", "有更新要重启后才生效", "系统标记了需要重启（通常是内核或基础库更新过）。", "挑一个业务低谷重启这台机器。"));
    }
    out
}

async fn exposure_items(ssh_password: bool) -> Vec<Item> {
    let mut out = Vec::new();
    if let Ok(o) = security::get_security_overview().await {
        if !o.firewall_active {
            out.push(item("firewall_off", "warning", "系统防火墙没有开启", "ufw / firewalld 都没有在工作，这台机器监听的端口全部直接暴露。", "在「安全」页开启防火墙；如果云厂商的安全组已经只放行必要端口，可以忽略。"));
        }
        if !o.fail2ban_running && ssh_password {
            out.push(item("fail2ban_off", "warning", "开着 SSH 密码登录，却没有防暴力破解", "fail2ban 没有运行：密码可以被无限次尝试。", "在「安全」页启用 fail2ban，或者关闭 SSH 密码登录。"));
        }
    }
    if let Ok(ss) = run("ss", &["-H", "-lnt"], 15).await {
        out.extend(port_items(&open_to_all(&ss)));
    }
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::metadata("/var/run/docker.sock").is_ok_and(|m| m.permissions().mode() & 0o002 != 0) {
            out.push(item("docker_sock", "critical", "Docker 套接字任何账号都能写", "/var/run/docker.sock 对所有用户可写：任何本地账号（包括网站用户）都能借它拿到 root。", "执行 chmod 660 /var/run/docker.sock，并查清是谁改的权限。"));
        }
    }
    out
}

async fn check() -> Result<Json<serde_json::Value>, ApiErr> {
    let mut items = Vec::new();
    let ssh = sshd_settings().await;
    if let Some(s) = &ssh {
        items.extend(ssh_items(s));
    }
    let passwd = parse_passwd(&std::fs::read_to_string("/etc/passwd").unwrap_or_default());
    items.extend(account_items(&passwd, &std::fs::read_to_string("/etc/shadow").unwrap_or_default()));
    items.extend(exposure_items(ssh.as_ref().is_some_and(|s| s.get("passwordauthentication").is_some_and(|v| v == "yes"))).await);
    items.extend(update_items().await);

    let (now, notes) = present().await;
    let keys_read = notes.is_empty();
    items.extend(notes);
    let baseline_at = match load_baseline() {
        Some(mut was) => {
            // A check that could not read the keys must not report every key as gone
            // next time: compare what was read, keep the accepted keys as they are.
            if !keys_read {
                was.keys.clear();
            }
            items.extend(changes(&was, &now));
            was.at
        }
        None if keys_read => {
            save_baseline(&now).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e))?;
            items.push(item("baseline", "info", "已记下当前状态，之后有变动会提示", format!("{} 个 SSH 登录公钥、{} 个可登录账号、{} 个计划任务文件、{} 个 sudo 授权文件。", now.keys.len(), now.logins.len(), now.cron.len(), now.sudoers.len()), "这是第一次检查。以后新增登录公钥、账号，或计划任务、sudo 授权有变动时，会在这里列出来。"));
            now.at.clone()
        }
        None => String::new(),
    };

    let rank = |s: &str| ["critical", "warning", "info"].iter().position(|x| *x == s).unwrap_or(3);
    items.sort_by_key(|i| rank(i.severity));
    let count = |s: &str| items.iter().filter(|i| i.severity == s).count();
    Ok(Json(serde_json::json!({
        "checked_at": chrono::Utc::now().to_rfc3339(),
        "critical": count("critical"),
        "warning": count("warning"),
        "info": count("info"),
        "baseline_at": baseline_at,
        "state_id": state_id(&now),
        "keys": now.keys.len(),
        "logins": now.logins,
        "items": items,
    })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AckBody {
    /// The `state_id` of the check whose findings were read.
    state_id: String,
}

/// Accept the state that was looked at: what was there is what should be
/// there. Anything that changed since that look has not been seen by anybody,
/// so it is not accepted along with the rest: check again first.
async fn ack(body: Option<Json<AckBody>>) -> Result<Json<serde_json::Value>, ApiErr> {
    let seen = body.map(|Json(b)| b.state_id).unwrap_or_default();
    let (now, notes) = present().await;
    if let Some(n) = notes.first() {
        return Err(err(StatusCode::BAD_GATEWAY, &format!("{}：{}。没有更新基线", n.title, n.detail)));
    }
    if seen.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "没有说明确认的是哪一次检查的结果（面板版本太旧）。没有更新基线"));
    }
    if seen != state_id(&now) {
        return Err(err(StatusCode::CONFLICT, "这台机器的登录公钥、账号、计划任务或 sudo 授权在上次检查之后又变了。请重新检查，看过新的变动再确认。没有更新基线"));
    }
    save_baseline(&now).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e))?;
    Ok(Json(serde_json::json!({ "ok": true, "at": now.at, "keys": now.keys.len(), "logins": now.logins.len() })))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/risk", get(check)).route("/plus/risk/ack", post(ack))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn security_updates_of_an_rpm_system_are_named_once() {
        let list = "ALSA-2026:1234 Important/Sec. openssl-libs-1:3.2.2-6.el9_5.1.x86_64\nALSA-2026:1234 Important/Sec. openssl-1:3.2.2-6.el9_5.1.x86_64\nALSA-2026:2000 Moderate/Sec.  kernel-core-5.14.0-503.el9.x86_64\nALSA-2026:2001 Moderate/Sec.  kernel-core-5.14.0-570.el9.x86_64\nALBA-2026:9 bugfix tzdata-2026a-1.el9.noarch\nLast metadata expiration check: 0:10:00 ago\n";
        assert_eq!(rpm_security(list), ["kernel-core", "openssl", "openssl-libs"]);
        assert!(rpm_security("").is_empty());
    }

    #[test]
    fn the_state_looked_at_has_a_name_that_changes_with_it() {
        let a = State { at: "2026-01-01 10:00".into(), keys: vec!["/root/.ssh/authorized_keys ssh-ed25519 ab me".into()], ..State::default() };
        // The time of the look is not part of what was looked at.
        assert_eq!(state_id(&a), state_id(&State { at: "later".into(), ..a.clone() }));
        let mut b = a.clone();
        b.keys.push("/var/lib/postgresql/.ssh/authorized_keys ssh-rsa cd x".into());
        assert_ne!(state_id(&a), state_id(&b));
    }

    fn keys_of(items: &[Item]) -> Vec<&str> {
        items.iter().map(|i| i.key.as_str()).collect()
    }

    #[test]
    fn ssh_settings_are_judged_by_what_sshd_runs_with() {
        let s = parse_sshd("port 22\npermitrootlogin yes\nPasswordAuthentication yes\npermitemptypasswords no\n");
        assert_eq!(keys_of(&ssh_items(&s)), ["ssh_root_password"]);
        // Root by key only is what the advice asks for.
        let s = parse_sshd("permitrootlogin without-password\npasswordauthentication yes\n");
        assert_eq!(keys_of(&ssh_items(&s)), ["ssh_password"]);
        let s = parse_sshd("permitrootlogin yes\npasswordauthentication no\n");
        assert!(ssh_items(&s).is_empty());
        let s = parse_sshd("permitrootlogin no\npasswordauthentication no\npermitemptypasswords yes\n");
        assert_eq!(keys_of(&ssh_items(&s)), ["ssh_empty_password"]);
    }

    #[test]
    fn a_second_root_and_an_empty_password_are_found() {
        let passwd = parse_passwd("root:x:0:0:root:/root:/bin/bash\nwww-data:x:33:33::/var/www:/usr/sbin/nologin\ntoor:x:0:0::/root:/bin/sh\nbob:x:1000:1000::/home/bob:/bin/bash\nsync:x:4:65534:sync:/bin:/bin/sync\n");
        assert_eq!(passwd.len(), 5);
        let shadow = "root:$y$j9T$abc:19000:0:99999:7:::\nbob::19000:0:99999:7:::\nwww-data:*:19000::::::\nsync::19000::::::\n";
        let items = account_items(&passwd, shadow);
        assert_eq!(keys_of(&items), ["uid0", "empty_password"]);
        assert!(items[0].detail.contains("toor") && !items[0].detail.contains("root、"));
        // An account that cannot log in is not a way in, whatever its password field says.
        assert!(items[1].detail.contains("bob") && !items[1].detail.contains("sync"));
        assert!(account_items(&parse_passwd("root:x:0:0::/root:/bin/bash\n"), "root:!:1::::::\n").is_empty());
    }

    #[test]
    fn only_ports_open_to_every_network_count() {
        let ss = "LISTEN 0 4096 127.0.0.1:3306 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:6379 0.0.0.0:*\nLISTEN 0 4096 *:2375 *:*\nLISTEN 0 128 [::]:22 [::]:*\nLISTEN 0 128 [::1]:5432 [::]:*\nLISTEN 0 5 0.0.0.0%eth0:5900 0.0.0.0:*\n";
        assert_eq!(open_to_all(ss), [22, 2375, 5900, 6379]);
        let items = port_items(&open_to_all(ss));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].severity, "critical");
        assert!(items[0].detail.contains("6379") && items[0].detail.contains("2375") && !items[0].detail.contains("3306"));
        assert_eq!(port_items(&[6379])[0].severity, "warning");
        assert!(port_items(&[22, 80, 443]).is_empty());
    }

    #[test]
    fn login_keys_are_told_apart_by_the_key_not_the_line() {
        let out = "@@ /root/.ssh/authorized_keys\n# a comment\nssh-ed25519 AAAAC3Nza1 me@laptop\n\ncommand=\"/bin/true\",no-pty ssh-rsa AAAAB3Nza2 backup job\n@@ /home/bob/.ssh/authorized_keys\nssh-ed25519 AAAAC3Nza1 me@laptop\nnot a key\n";
        let keys = parse_keys(out);
        assert_eq!(keys.len(), 3, "{keys:?}");
        assert!(keys.iter().any(|k| k.starts_with("/home/bob/.ssh/authorized_keys ssh-ed25519 ") && k.ends_with("me@laptop")));
        assert!(keys.iter().any(|k| k.contains("ssh-rsa") && k.contains("backup job") && k.contains("带限制选项")));
        // The same key under another comment is the same key in the fingerprint…
        let a = key_line("ssh-ed25519 AAAAC3Nza1 one").unwrap();
        let b = key_line("ssh-ed25519 AAAAC3Nza1 two").unwrap();
        assert_eq!(a.split(' ').nth(1), b.split(' ').nth(1));
        // …and another key is another.
        assert_ne!(a.split(' ').nth(1), key_line("ssh-ed25519 AAAAC3Nza9 one").unwrap().split(' ').nth(1));
    }

    #[test]
    fn only_what_is_new_or_changed_is_reported() {
        let was = State { at: "2026-12-01 10:00".into(), keys: vec!["/root/.ssh/authorized_keys ssh-ed25519 aa me".into(), "/root/.ssh/authorized_keys ssh-rsa bb old".into()], logins: vec!["root:0".into()], cron: BTreeMap::from([("/etc/crontab".into(), "1".into()), ("/etc/cron.d/gone".into(), "2".into())]), sudoers: BTreeMap::from([("/etc/sudoers".into(), "9".into())]) };
        assert!(changes(&was, &was).is_empty());
        // A key that was removed is no risk.
        let mut now = was.clone();
        now.keys.pop();
        assert!(changes(&was, &now).is_empty());
        now.keys.push("/home/x/.ssh/authorized_keys ssh-ed25519 cc stranger".into());
        now.logins.push("x:1001".into());
        now.cron = BTreeMap::from([("/etc/crontab".into(), "1b".into()), ("/etc/cron.d/new".into(), "3".into())]);
        let items = changes(&was, &now);
        assert_eq!(keys_of(&items), ["new_keys", "new_logins", "cron_changed"]);
        assert_eq!(items[0].severity, "critical");
        assert!(items.iter().all(|i| i.change));
        assert!(items[0].detail.contains("stranger") && !items[0].detail.contains(" me"));
        assert!(items[2].detail.contains("/etc/crontab（内容变了）") && items[2].detail.contains("/etc/cron.d/new（新增）") && items[2].detail.contains("/etc/cron.d/gone（已删除）"));
    }
}
