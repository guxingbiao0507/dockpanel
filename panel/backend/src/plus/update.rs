//! Updating this fork: from its own releases, the panel and every node in one go.
//!
//! The releases upstream's updater would download are upstream's, and installing
//! one removes everything Plus adds, so its two buttons stay refused. The work
//! itself is still upstream's: nodes one after another, each confirmed from the
//! version it reports afterwards and put back when it does not come up; then a
//! snapshot, then the panel. This module only decides what may be installed,
//! from where, and tells the operator how it went.
//!
//! The panel restarts itself as the last step, so nothing here may depend on the
//! process that started the update still being there: what is shown is worked out
//! afresh each time from what was asked for ([`Ask`]) and what is on record.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::{extract::State, http::StatusCode, routing::{get, post}, Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use super::{audit, R};
use crate::auth::AdminUser;
use crate::error::{err, internal_error, ApiError};
use crate::models::FleetUpdateRun;
use crate::services::panel_update::{self, FleetPlanRow, UpdateState, UpdateStateHandle};
use crate::services::telemetry_collector;
use crate::AppState;

/// Written by the site's installer; a panel built by hand has none.
const URL_FILE: &str = "/opt/dockpanel/scripts/plus/download-url";
/// Where `update.sh` leaves how it went.
const VERDICT: &str = "/var/lib/dockpanel/last-panel-update.json";
const SEEN: &str = "plus_update_seen";
const ASKED: &str = "plus_update_asked";

/// One run at a time, over both halves.
static BUSY: AtomicBool = AtomicBool::new(false);
static BOOT: LazyLock<Instant> = LazyLock::new(Instant::now);

const WHY: &str = "这里只能下载到原版程序，换上后 Plus 功能会全部消失，所以没有执行。请用「面板更新」最上面的一键升级";

/// Refuse upstream's own update of the panel or of its nodes.
pub fn refuse() -> Result<(), ApiError> {
    Err(err(StatusCode::CONFLICT, WHY))
}

/// The version nodes are told to move to by themselves: none. They move when the
/// administrator presses the button, together with the panel.
pub fn agent_target(_upstream: String) -> Option<String> {
    None
}

/// What this program calls itself: the Plus release it was built as, or
/// upstream's version when built by hand. Two Plus releases can share an upstream
/// version, so the crate's own cannot tell whether an update landed.
pub fn running() -> &'static str {
    match option_env!("DPPLUS_VERSION") {
        Some(v) if !v.is_empty() => v,
        _ => env!("CARGO_PKG_VERSION"),
    }
}

/// `2.273.4-plus.1` as numbers; upstream's own `2.273.4` counts as `-plus.0`.
fn key(v: &str) -> Option<[u64; 4]> {
    let v = v.strip_prefix('v').unwrap_or(v);
    let (core, n) = v.split_once("-plus.").unwrap_or((v, "0"));
    let num = |s: &str| (!s.is_empty() && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok()).flatten();
    let core: [u64; 3] = core.split('.').map(num).collect::<Option<Vec<_>>>()?.try_into().ok()?;
    Some([core[0], core[1], core[2], num(n)?])
}

/// A release of this fork. It ends up in a download path.
pub fn is_release(v: &str) -> bool {
    key(v).is_some_and(|k| k[3] > 0)
}

/// A version nobody can read is older than anything: that node needs the update most.
fn newer(a: &str, b: &str) -> bool {
    key(a) > key(b)
}

/// Encrypted, except on this machine.
fn is_download_url(u: &str) -> bool {
    let host = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://").filter(|r| ["127.0.0.1", "localhost"].contains(&r.split([':', '/']).next().unwrap_or(""))));
    host.is_some_and(|r| !r.is_empty() && u.len() <= 300 && u.bytes().all(|b| b.is_ascii_alphanumeric() || b".:/-_~".contains(&b)))
}

/// Where this panel gets its releases from; nodes are sent to the same place.
pub fn download_url() -> Option<String> {
    let u = std::fs::read_to_string(URL_FILE).ok()?.trim().trim_end_matches('/').to_string();
    is_download_url(&u).then_some(u)
}

// ── What is out there ───────────────────────────────────────────────────────

#[derive(Default, Serialize, Deserialize)]
struct Seen {
    latest: String,
    date: String,
    checked_at: Option<DateTime<Utc>>,
    error: String,
}

async fn load<T: for<'a> Deserialize<'a>>(db: &PgPool, name: &str) -> Option<T> {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = $1").bind(name).fetch_optional(db).await.ok()?;
    serde_json::from_str(&row?.0).ok()
}

async fn save<T: Serialize>(db: &PgPool, name: &str, v: &T) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
        .bind(name).bind(serde_json::to_string(v).unwrap_or_default()).execute(db).await.map(|_| ())
}

/// The version and date in `latest.json`.
fn parse_latest(body: &[u8]) -> Option<(String, String)> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let version = v["version"].as_str().filter(|v| is_release(v))?.trim_start_matches('v').to_string();
    Some((version, v["date"].as_str().unwrap_or("").chars().take(20).collect()))
}

async fn fetch(url: &str) -> Result<(String, String), String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build().map_err(|e| e.to_string())?;
    let mut r = client.get(format!("{url}/latest.json")).header("User-Agent", "QuickPanel").send().await.map_err(|_| "连不上下载网站，请检查服务器的网络后再试".to_string())?;
    if !r.status().is_success() {
        return Err(format!("下载网站返回 {}，请稍后再试", r.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(c) = r.chunk().await.map_err(|_| "从下载网站取版本信息时断开了，请稍后再试".to_string())? {
        body.extend_from_slice(&c);
        if body.len() > 1 << 20 {
            break;
        }
    }
    parse_latest(&body).ok_or_else(|| "下载网站给的版本信息不对，请稍后再试".into())
}

/// Look for a new release. Called on upstream's schedule in place of its own look
/// at upstream's releases, which this panel could not install; `false` leaves a
/// panel built by hand to upstream's.
pub async fn poll(db: &PgPool) -> bool {
    let Some(url) = download_url() else { return false };
    let _ = sqlx::query("DELETE FROM settings WHERE key IN ('update_available_version', 'update_release_notes', 'update_release_url')").execute(db).await;
    let mut seen: Seen = load(db, SEEN).await.unwrap_or_default();
    match fetch(&url).await {
        Ok((latest, date)) => seen = Seen { latest, date, checked_at: Some(Utc::now()), error: String::new() },
        // What was found before still stands, and so does the time it was found.
        Err(e) => seen.error = e,
    }
    if let Err(e) = save(db, SEEN, &seen).await {
        tracing::warn!("plus: could not store the update check: {e}");
    }
    true
}

// ── What was asked for, and how it is going ─────────────────────────────────

#[derive(Serialize, Deserialize)]
struct Ask {
    at: DateTime<Utc>,
    target: String,
    by: String,
    /// The panel too, or its nodes only.
    panel: bool,
    /// The nodes' half, on upstream's table; none when no node needed it.
    run: Option<Uuid>,
    /// Why the panel's half could not even start.
    error: String,
}

struct Facts<'a> {
    /// `None` when there is no such run; `Some(None)` while it has no outcome.
    nodes: Option<Option<&'a str>>,
    busy: bool,
    in_flight: bool,
    running: &'a str,
    /// The updater's own record, if it is about this run.
    verdict: Option<(bool, String)>,
    just_started: bool,
}

/// Where the last run stands: `nodes`, `panel`, `checking`, `done`, `stopped` or `failed`.
fn stage(a: &Ask, f: Facts) -> (&'static str, String) {
    match f.nodes {
        Some(None) if f.busy => return ("nodes", String::new()),
        Some(None) => return ("failed", "升级节点时面板重启了，剩下的没有继续。再点一次升级即可，已经升好的会跳过".into()),
        Some(Some(o)) if o != "success" => return ("stopped", if a.panel { "有节点没有升级成功，后面的节点和面板都没有动" } else { "有节点没有升级成功，后面的节点没有动" }.into()),
        _ => {}
    }
    if !a.panel {
        return ("done", String::new());
    }
    if !a.error.is_empty() {
        return ("failed", a.error.clone());
    }
    if key(f.running) == key(&a.target) {
        // The new program is up, but the updater puts the old one back when its checks fail.
        return match f.verdict {
            Some((false, why)) => ("failed", why),
            None if f.just_started => ("checking", String::new()),
            _ => ("done", String::new()),
        };
    }
    match f.verdict {
        Some((false, why)) => ("failed", why),
        _ if f.busy || f.in_flight => ("panel", String::new()),
        _ => ("failed", "没有拿到升级结果，面板还是原来的版本。请到服务器上执行 bash /opt/dockpanel/scripts/update.sh 看具体原因".into()),
    }
}

/// `update.sh`'s record, when it was written after the run began and for its version.
fn verdict_for(v: &Value, a: &Ask) -> Option<(bool, String)> {
    let at: DateTime<Utc> = v["finished_at"].as_str()?.parse().ok()?;
    let same = v["target_version"].as_str().is_some_and(|t| key(t) == key(&a.target));
    if !same || at + chrono::Duration::seconds(1) < a.at {
        return None;
    }
    let why = match v["stage"].as_str().unwrap_or("") {
        "download" => v["detail"].as_str().unwrap_or("").to_string(),
        "rollback" if v["detail"].as_str().is_some_and(|d| d.contains("did not complete")) => "新版本没有通过检查，换回旧版本时也出错了，需要到服务器上处理".into(),
        "rollback" => "新版本启动后没有通过检查，已经换回原来的版本".into(),
        s => format!("停在 {s} 这一步：{}", v["detail"].as_str().unwrap_or("")),
    };
    Some((v["ok"].as_bool()?, why))
}

async fn last_run(state: &AppState) -> Result<Value, ApiError> {
    let Some(a) = load::<Ask>(&state.db, ASKED).await else { return Ok(Value::Null) };
    let run: Option<FleetUpdateRun> = match a.run {
        Some(id) => sqlx::query_as("SELECT * FROM fleet_update_runs WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("update run", e))?,
        None => None,
    };
    let verdict = panel_update::last_panel_update_result().await.and_then(|v| verdict_for(&v, &a));
    let (stage, why) = stage(&a, Facts {
        nodes: run.as_ref().map(|r| r.outcome.as_deref()),
        busy: BUSY.load(Ordering::SeqCst),
        in_flight: matches!(panel_update::current_state(&state.panel_update_state, &state.db).await, UpdateState::InFlight { .. }),
        running: running(),
        verdict,
        just_started: BOOT.elapsed() < Duration::from_secs(180),
    });
    Ok(json!({
        "at": a.at, "target": a.target, "by": a.by, "panel": a.panel, "stage": stage, "why": why,
        "nodes": run.map(|r| json!({ "plan": r.plan, "progress": r.progress })),
    }))
}

// ── Routes ──────────────────────────────────────────────────────────────────

async fn overview(State(state): State<AppState>, AdminUser(_): AdminUser) -> R {
    let url = download_url();
    let seen: Seen = load(&state.db, SEEN).await.unwrap_or_default();
    let rows: Vec<(Uuid, String, Option<String>, bool)> =
        sqlx::query_as("SELECT id, name, agent_version, COALESCE(last_seen_at > NOW() - INTERVAL '5 minutes', false) FROM servers WHERE is_local = false ORDER BY name")
            .fetch_all(&state.db).await.map_err(|e| internal_error("update nodes", e))?;
    let fresh = url.is_some() && newer(&seen.latest, running());
    let goal = if fresh { seen.latest.as_str() } else { running() };
    let nodes: Vec<Value> = rows.into_iter().map(|(id, name, version, online)| json!({
        "id": id, "name": name, "online": online, "version": version,
        // What pressing the button would move: to the new release, or up to the panel's own.
        "behind": is_release(goal) && newer(goal, version.as_deref().unwrap_or("")),
    })).collect();
    Ok(Json(json!({
        "running": running(), "can": url.is_some(), "site": url.map(|u| u.trim_end_matches("/dl").to_string()),
        "latest": seen.latest, "date": seen.date, "fresh": fresh, "checked_at": seen.checked_at, "check_error": seen.error,
        "nodes": nodes, "run": last_run(&state).await?,
    })))
}

async fn check(State(state): State<AppState>, AdminUser(claims): AdminUser) -> R {
    telemetry_collector::check_for_updates_manual(&state.db).await;
    overview(State(state), AdminUser(claims)).await
}

#[derive(Deserialize)]
struct StartInput {
    /// What the administrator saw on the button. A release that came out since is not it.
    target: String,
    /// The panel, after its nodes.
    #[serde(default)]
    panel: bool,
    #[serde(default)]
    nodes: bool,
}

/// May this be started? Separate from the handler so that the rules can be tested.
fn admit(b: &StartInput, latest: &str, running: &str, can: bool) -> Result<(), &'static str> {
    if !can {
        return Err("这个面板是从源码编译的，没有下载地址，不能一键升级。请在服务器上从源码更新，或用网站上的安装命令换成安装版");
    }
    if !b.panel && !b.nodes {
        return Err("没有选择要升级什么");
    }
    let want = if b.panel { latest } else { running };
    if !is_release(want) || key(&b.target) != key(want) {
        return Err("版本已经变了，请刷新页面再试");
    }
    if b.panel && !newer(latest, running) {
        return Err("面板已经是最新版本");
    }
    Ok(())
}

/// Released however the run ends, a panic included.
struct Busy;
impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

async fn start(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(b): Json<StartInput>) -> R {
    let seen: Seen = load(&state.db, SEEN).await.unwrap_or_default();
    admit(&b, &seen.latest, running(), download_url().is_some()).map_err(|m| err(StatusCode::BAD_REQUEST, m))?;
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err(err(StatusCode::CONFLICT, "已经有一次升级在进行"));
    }
    let busy = Busy;
    if matches!(panel_update::current_state(&state.panel_update_state, &state.db).await, UpdateState::InFlight { .. }) {
        return Err(err(StatusCode::CONFLICT, "已经有一次升级或回滚在进行"));
    }
    let target = format!("v{}", b.target.trim_start_matches('v'));
    let mut plan: Vec<FleetPlanRow> = Vec::new();
    if b.nodes {
        plan = panel_update::build_fleet_plan(&state.db, claims.sub, true, &target).await.map_err(|e| internal_error("update plan", e))?;
        plan.retain(|n| newer(&target, n.agent_version.as_deref().unwrap_or("")));
    }
    if plan.is_empty() && !b.panel {
        return Err(err(StatusCode::BAD_REQUEST, "没有需要升级的在线节点"));
    }
    let run = if plan.is_empty() { None } else {
        Some(panel_update::create_fleet_run(&state.db, &target, &plan, true, b.panel, Some(claims.sub)).await.map_err(|e| internal_error("update run", e))?)
    };
    if b.panel {
        // Tried again within a second of a failure, the old reason would pass for this run's.
        let _ = tokio::fs::remove_file(VERDICT).await;
    }
    let ask = Ask { at: Utc::now(), target: target.clone(), by: claims.email.clone(), panel: b.panel, run, error: String::new() };
    save(&state.db, ASKED, &ask).await.map_err(|e| internal_error("update run", e))?;
    audit(&state, &claims, None, "plus.update.start", "panel", &target).await;
    tokio::spawn(go(state.db.clone(), state.agents.clone(), state.panel_update_state.clone(), ask, plan, busy));
    Ok(Json(json!({ "ok": true })))
}

async fn go(db: PgPool, agents: crate::services::agent::AgentRegistry, panel: UpdateStateHandle, mut ask: Ask, plan: Vec<FleetPlanRow>, _busy: Busy) {
    if let Some(run) = ask.run {
        panel_update::execute_fleet_plan(db.clone(), agents, run, plan, ask.target.clone(), true, None).await;
        let outcome: Option<(Option<String>,)> = sqlx::query_as("SELECT outcome FROM fleet_update_runs WHERE id = $1").bind(run).fetch_optional(&db).await.unwrap_or(None);
        if outcome.and_then(|o| o.0).as_deref() != Some("success") {
            return;
        }
    }
    if !ask.panel {
        return;
    }
    if let Err(e) = panel_update::start_panel_update(panel, db.clone(), ask.target.clone(), Some(ask.by.clone())).await {
        tracing::error!("plus: the panel update could not start: {e}");
        ask.error = format!("面板升级没有开始：{e}");
        let _ = save(&db, ASKED, &ask).await;
    }
}

pub fn router() -> Router<AppState> {
    LazyLock::force(&BOOT);
    Router::new()
        .route("/api/plus/update", get(overview))
        .route("/api/plus/update/check", post(check))
        .route("/api/plus/update/start", post(start))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neither_the_panel_nor_its_nodes_move_to_an_upstream_release() {
        let (code, body) = refuse().unwrap_err();
        assert_eq!(code, StatusCode::CONFLICT);
        assert!(body.0["error"].as_str().unwrap().contains("Plus 功能会全部消失"));
        assert_eq!(agent_target("v9.9.9".into()), None);
        assert!(!is_release("v9.9.9") && !is_release("2.0.0-plus.0"));
    }

    #[test]
    fn versions_are_ordered_by_number_and_nothing_else_passes() {
        assert!(newer("v2.273.4-plus.2", "2.273.4-plus.1") && newer("2.273.4-plus.10", "2.273.4-plus.9"));
        assert!(newer("2.274.0-plus.1", "2.273.9-plus.7") && newer("2.273.4-plus.1", "2.273.4"));
        assert!(newer("2.273.4-plus.1", "") && newer("2.273.4-plus.1", "unknown"));
        assert!(!newer("2.273.4-plus.1", "v2.273.4-plus.1") && !newer("", "2.273.4"));
        for bad in ["", "v", "2.273-plus.1", "2.273.4-plus.", "2.273.4-plus.1;rm", "2.273.4-plus.1/..", "2.273.4-rc.1", "vv2.273.4-plus.1", "2.273.4-plus.+1", "2.273.4.5-plus.1"] {
            assert!(!is_release(bad), "{bad}");
        }
    }

    #[test]
    fn downloads_are_encrypted_and_the_address_is_plain() {
        assert!(is_download_url("https://a.example/dl") && is_download_url("http://127.0.0.1:8099") && is_download_url("http://localhost/dl"));
        for bad in ["", "https://", "http://a.example/dl", "http://127.0.0.1.a.example/dl", "http://localhost@a.example", "https://a.example/dl x", "https://a.example/$(id)", "file:///etc"] {
            assert!(!is_download_url(bad), "{bad}");
        }
    }

    #[test]
    fn only_a_release_of_this_fork_is_taken_from_the_site() {
        assert_eq!(parse_latest(br#"{"version":"v2.273.4-plus.2","date":"2026-12-30"}"#), Some(("2.273.4-plus.2".into(), "2026-12-30".into())));
        for bad in ["", "<html>", "{}", r#"{"version":"v9.9.9"}"#, r#"{"version":7}"#] {
            assert_eq!(parse_latest(bad.as_bytes()), None, "{bad}");
        }
    }

    #[test]
    fn what_was_on_the_button_is_what_starts() {
        let b = |target: &str, panel, nodes| StartInput { target: target.into(), panel, nodes };
        let (new, old) = ("2.0.0-plus.2", "2.0.0-plus.1");
        assert!(admit(&b("v2.0.0-plus.2", true, true), new, old, true).is_ok() && admit(&b(old, false, true), new, old, true).is_ok());
        // From source, a release that came out since, an older one, nothing chosen, a nodes-only run past the panel.
        assert!(admit(&b(new, true, true), new, old, false).is_err());
        assert!(admit(&b("2.0.0-plus.3", true, true), new, old, true).is_err());
        assert!(admit(&b(old, true, true), old, old, true).is_err() && admit(&b(old, true, true), old, new, true).is_err());
        assert!(admit(&b(new, false, false), new, old, true).is_err() && admit(&b(new, false, true), new, old, true).is_err());
        assert!(admit(&b("", true, true), "", old, true).is_err() && admit(&b("2.0.0", false, true), "", "2.0.0", true).is_err());
    }

    fn asked(panel: bool) -> Ask {
        Ask { at: "2026-12-30T10:00:00.5Z".parse().unwrap(), target: "v2.0.0-plus.2".into(), by: String::new(), panel, run: None, error: String::new() }
    }

    #[test]
    fn the_last_run_is_told_as_it_is() {
        let (old, new) = ("2.0.0-plus.1", "2.0.0-plus.2");
        let f = |nodes, busy, in_flight, running, verdict: Option<bool>, just_started| Facts { nodes, busy, in_flight, running, verdict: verdict.map(|ok| (ok, "why".to_string())), just_started };
        let s = |panel, x| stage(&asked(panel), x).0;
        assert_eq!(s(true, f(Some(None), true, false, old, None, false)), "nodes");
        assert_eq!(s(true, f(Some(None), false, false, old, None, true)), "failed"); // restarted half way
        assert_eq!(s(true, f(Some(Some("halted")), false, false, old, None, false)), "stopped");
        assert_eq!(s(false, f(Some(Some("success")), false, false, old, None, false)), "done");
        assert_eq!(s(true, f(Some(Some("success")), true, false, old, None, false)), "panel");
        assert_eq!(s(true, f(None, false, true, old, None, false)), "panel");
        assert_eq!(s(true, f(None, false, false, new, None, true)), "checking");
        assert_eq!(s(true, f(None, false, false, new, Some(true), true)), "done");
        assert_eq!(s(true, f(None, false, false, old, Some(false), true)), "failed"); // put back
        assert_eq!(s(true, f(None, false, true, old, Some(false), false)), "failed"); // said so before upstream's row is closed
        assert_eq!(s(true, f(None, false, false, old, None, false)), "failed");
        let mut a = asked(true);
        a.error = "x".into();
        assert_eq!(stage(&a, f(None, false, false, old, None, false)), ("failed", "x".into()));
    }

    #[test]
    fn an_older_record_is_not_this_runs() {
        let v = |t: &str, at: &str, ok: bool, stage: &str| json!({ "target_version": t, "ok": ok, "stage": stage, "detail": "d", "finished_at": at });
        assert_eq!(verdict_for(&v("v2.0.0-plus.2", "2026-12-30T10:00:00Z", false, "download"), &asked(true)), Some((false, "d".into())));
        assert!(verdict_for(&v("v2.0.0-plus.2", "2026-12-30T10:01:00Z", false, "rollback"), &asked(true)).unwrap().1.contains("换回"));
        assert_eq!(verdict_for(&v("v2.0.0-plus.2", "2026-12-30T09:59:00Z", false, "download"), &asked(true)), None);
        assert_eq!(verdict_for(&v("v2.0.0-plus.1", "2026-12-30T10:01:00Z", true, "complete"), &asked(true)), None);
        assert_eq!(verdict_for(&json!({}), &asked(true)), None);
    }
}
