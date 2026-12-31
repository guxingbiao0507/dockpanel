//! A node's terminal through the panel, with every session kept for the audit.
//!
//! Upstream's browser dials the node agent itself, so a terminal exists for the
//! panel's own machine only, and what was recorded stayed on that machine as a
//! file nobody could play. Here the panel stands in between: the browser talks
//! to the panel, the panel talks to the agent of whichever node was asked for
//! (the same signed ticket, the same pinned certificate as every other call to
//! that node). Because everything passes through, the panel can keep it:
//!
//! * who opened a shell on which node, from where, when and for how long: always;
//! * what the screen showed, as an asciicast file on the panel's machine, unless
//!   the admin switched session recording off;
//! * the command lines, put back together from the keys.
//!
//! Only the root shell of a node goes this way, and only for administrators. A
//! site's shell keeps upstream's direct path and its recording on the node.
//!
//! Upstream guards against exactly this kind of relay (J9 in
//! `tests/unattended-host-scope-pin-e2e.sh`): a proxy that carried a ticket to an
//! agent while the shell's scope came from a `?domain=` parameter would turn a
//! missing parameter into a root shell. What makes this relay safe, and has to
//! stay true for as long as it exists:
//!
//! * the agent takes the scope from the SIGNED ticket (upstream v2.75.0), never
//!   from the query string;
//! * the ticket is signed here, per connection, with the scope fixed to the whole
//!   machine: nobody else's ticket is ever carried;
//! * nothing the browser sends reaches the agent's URL except the window size,
//!   as two numbers;
//! * the route is for administrators. Any administrator may open any node, which
//!   is no more than they already have: a root shell on the panel's own machine,
//!   where every node's token is kept.
//!
//! `p14_fleet` checks these against a stand-in node.
//!
//! The command lines are an approximation: a line completed with Tab or fetched
//! from the history is marked as such, and the recording is what counts. A line
//! the terminal did not echo (a password at a prompt) is not stored.

use std::io::Write;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket},
        Path, Query, State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};
use uuid::Uuid;

use super::{audit, seg, R};
use crate::auth::{AdminUser, Claims};
use crate::error::{err, internal_error, ApiError};
use crate::AppState;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS plus_term_sessions (
    id UUID PRIMARY KEY,
    user_id UUID,
    email TEXT NOT NULL,
    server_id UUID,
    server_name TEXT NOT NULL,
    client_ip TEXT NOT NULL DEFAULT '',
    cols INT NOT NULL DEFAULT 80,
    lines INT NOT NULL DEFAULT 24,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ,
    ended_by TEXT NOT NULL DEFAULT '',
    bytes_out BIGINT NOT NULL DEFAULT 0,
    commands INT NOT NULL DEFAULT 0,
    recorded BOOLEAN NOT NULL DEFAULT FALSE,
    cast_bytes BIGINT NOT NULL DEFAULT 0
)";
pub const DDL_CMDS: &str = "CREATE TABLE IF NOT EXISTS plus_term_cmds (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES plus_term_sessions(id) ON DELETE CASCADE,
    at_ms BIGINT NOT NULL,
    line TEXT NOT NULL
)";
pub const DDL_CMDS_INDEX: &str = "CREATE INDEX IF NOT EXISTS plus_term_cmds_session ON plus_term_cmds (session_id, id)";
/// A session still open when the panel starts was cut off by the restart.
pub const DDL_CLOSE: &str = "UPDATE plus_term_sessions SET ended_at = NOW(), ended_by = 'panel_restart' WHERE ended_at IS NULL";

/// Recordings of the sessions relayed here.
const DIR: &str = "/var/lib/dockpanel/plus-term";
/// Where a node's own agent records the sessions dialled directly (site shells).
const NODE_DIR: &str = "/var/lib/dockpanel/recordings";
/// One recording stops growing here, and the session ends with it: nothing
/// happens on a node that is not on the recording.
const CAST_MAX: u64 = 50 * 1024 * 1024;
const MAX_SESSIONS: u32 = 24;
const MAX_COMMANDS: i32 = 5000;
/// A session nobody types in and nothing is printed in ends after this long: a
/// little more than the agent's own limit, so that the agent's goodbye arrives.
const IDLE_MAX: Duration = Duration::from_secs(31 * 60);
/// Output without a single key for this long ends it too (the agent's limit, and a minute).
const UNATTENDED_MAX: Duration = Duration::from_secs(4 * 3600 + 60);
/// However busy, no session outlives this (the agent's limit, and a minute).
const SESSION_MAX: Duration = Duration::from_secs(8 * 3600 + 60);
const KEEP_DAYS_KEY: &str = "plus_term_keep_days";
const KEEP_DAYS: i64 = 180;
const MAX_MB_KEY: &str = "plus_term_max_mb";
const MAX_MB: i64 = 2048;
/// A recording this young is never dropped for size: turning the size limit
/// down is not a way to make last night's session disappear.
const PROTECT_DAYS: i64 = 7;

static OPEN: AtomicU32 = AtomicU32::new(0);

/// A WebSocket close code of our own: the panel refused, dialling again is no use.
const REFUSED: u16 = 4403;

const HIDDEN: &str = "（没有回显的输入，未保存，可能是密码）";
const FROM_HISTORY: &str = "（从历史记录调出的命令，内容见录像）";

// ── The keys, put back into lines ───────────────────────────────────────

/// A line that was sent off, waiting to be seen echoed.
#[derive(Debug, Clone, PartialEq)]
struct Sent {
    text: String,
    /// Every character typed for the line, also those erased again.
    raw: String,
    history: bool,
    completed: bool,
    /// How much output there had been when the line's first key came.
    mark: u64,
    at: Duration,
}

/// Skips terminal escape sequences in a stream of characters.
#[derive(Default, Clone, Copy, PartialEq)]
enum Esc {
    #[default]
    No,
    Start,
    Csi,
    Ss3,
    /// An OSC string, up to BEL or ESC \.
    Osc,
}

impl Esc {
    /// `None` when the character belongs to an escape sequence; the final
    /// character of a finished sequence is given back in `ended`.
    fn pass(&mut self, c: char, ended: &mut Option<char>) -> bool {
        match *self {
            Esc::No if c == '\x1b' => *self = Esc::Start,
            Esc::No => return true,
            Esc::Start => {
                *self = match c {
                    '[' => Esc::Csi,
                    'O' => Esc::Ss3,
                    ']' => Esc::Osc,
                    _ => Esc::No,
                }
            }
            Esc::Csi if ('\x40'..='\x7e').contains(&c) => {
                *ended = Some(c);
                *self = Esc::No;
            }
            Esc::Csi => {}
            Esc::Ss3 => {
                *ended = Some(c);
                *self = Esc::No;
            }
            Esc::Osc if c == '\x07' => *self = Esc::No,
            Esc::Osc if c == '\x1b' => *self = Esc::Start,
            Esc::Osc => {}
        }
        false
    }
}

#[derive(Default)]
struct Keys {
    line: String,
    raw: String,
    esc: Esc,
    history: bool,
    completed: bool,
    mark: u64,
}

impl Keys {
    /// Take in what was typed. `out` is how much output there has been so far.
    fn feed(&mut self, data: &str, out: u64, at: Duration, sent: &mut Vec<Sent>) {
        for c in data.chars() {
            let mut ended = None;
            if !self.esc.pass(c, &mut ended) {
                // Up and down fetch a line from the history: what runs is not what was typed.
                if matches!(ended, Some('A' | 'B')) {
                    self.history = true;
                }
                continue;
            }
            match c {
                '\r' | '\n' => {
                    let text = self.line.trim().to_string();
                    if !text.is_empty() || self.history {
                        sent.push(Sent { text, raw: std::mem::take(&mut self.raw), history: self.history, completed: self.completed, mark: self.mark, at });
                    }
                    self.clear();
                }
                '\x7f' | '\x08' => {
                    self.line.pop();
                }
                '\x03' | '\x15' => self.clear(),
                '\x17' => {
                    let keep = self.line.trim_end().rfind(' ').map(|i| i + 1).unwrap_or(0);
                    self.line.truncate(keep);
                }
                '\t' => self.completed = true,
                '\x12' => self.history = true,
                c if c < ' ' => {}
                c => {
                    if self.raw.is_empty() {
                        self.mark = out;
                    }
                    if self.line.len() < 2000 {
                        self.line.push(c);
                        self.raw.push(c);
                    }
                }
            }
        }
    }

    fn clear(&mut self) {
        self.line.clear();
        self.raw.clear();
        self.history = false;
        self.completed = false;
    }
}

/// The printable part of the latest output, to find a typed line in. A
/// backspace takes the last character away again, the way it does on the screen,
/// so that a line corrected while typing is found as it finally stood.
#[derive(Default)]
struct Echo {
    tail: Vec<u8>,
    /// Where `tail` begins, counted in bytes since the session started.
    base: u64,
    esc: Esc,
}

impl Echo {
    const KEEP: usize = 16 * 1024;

    /// How much there is so far: the place a line typed now would be echoed at.
    fn at(&self) -> u64 {
        self.base + self.tail.len() as u64
    }

    fn feed(&mut self, data: &str) {
        let mut buf = [0u8; 4];
        for c in data.chars() {
            let mut ended = None;
            if !self.esc.pass(c, &mut ended) {
                continue;
            }
            if c == '\x08' {
                while let Some(b) = self.tail.pop() {
                    if b & 0xc0 != 0x80 {
                        break;
                    }
                }
            } else if c >= ' ' && c != '\x7f' {
                self.tail.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
        if self.tail.len() > Self::KEEP * 2 {
            let cut = self.tail.len() - Self::KEEP;
            self.tail.drain(..cut);
            self.base += cut as u64;
        }
    }

    /// Was the start of `text` printed after `mark`?
    fn shows(&self, text: &str, mark: u64) -> bool {
        let needle: String = text.chars().take(12).collect();
        let from = mark.saturating_sub(self.base).min(self.tail.len() as u64) as usize;
        !needle.is_empty() && self.tail[from..].windows(needle.len()).any(|w| w == needle.as_bytes())
    }
}

/// Decide about the lines sent off: echoed ones become commands, the others are
/// given up after a moment (`last` = the session is over, nothing more will come).
fn settle(sent: &mut Vec<Sent>, echo: &Echo, now: Duration, last: bool) -> Vec<(Duration, String)> {
    let mut out = Vec::new();
    let mut rest = Vec::new();
    for s in sent.drain(..) {
        // As it finally stood, or as it was typed before the corrections.
        let shown = echo.shows(&s.text, s.mark) || echo.shows(&s.raw, s.mark);
        if s.text.is_empty() {
            out.push((s.at, FROM_HISTORY.to_string()));
        } else if shown {
            let note = match (s.history, s.completed) {
                (true, _) => "  ⟨经历史记录修改，以录像为准⟩",
                (false, true) => "  ⟨用过 Tab 补全，以录像为准⟩",
                _ => "",
            };
            let text: String = s.text.chars().take(1000).collect();
            out.push((s.at, format!("{text}{note}")));
        } else if last || now.saturating_sub(s.at) > Duration::from_secs(3) {
            out.push((s.at, HIDDEN.to_string()));
        } else {
            rest.push(s);
        }
    }
    *sent = rest;
    out
}

// ── The recording ───────────────────────────────────────────────────────

struct Cast {
    file: std::io::BufWriter<std::fs::File>,
    written: u64,
    full: bool,
    flushed: Instant,
}

impl Cast {
    fn create(id: Uuid, title: &str, cols: u16, rows: u16) -> std::io::Result<Self> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(DIR)?;
        let file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(format!("{DIR}/{id}.cast"))?;
        let mut cast = Self { file: std::io::BufWriter::new(file), written: 0, full: false, flushed: Instant::now() };
        let head = json!({ "version": 2, "width": cols, "height": rows, "timestamp": chrono::Utc::now().timestamp(), "title": title, "env": { "TERM": "xterm-256color", "SHELL": "/bin/bash" } });
        cast.line(&head.to_string())?;
        Ok(cast)
    }

    fn line(&mut self, text: &str) -> std::io::Result<()> {
        self.file.write_all(text.as_bytes())?;
        self.file.write_all(b"\n")?;
        self.written += text.len() as u64 + 1;
        Ok(())
    }

    fn event(&mut self, at: Duration, kind: &str, data: &str) {
        if self.full {
            return;
        }
        let mut event = json!([at.as_secs_f64(), kind, data]).to_string();
        if self.written + event.len() as u64 > CAST_MAX {
            self.full = true;
            event = json!([at.as_secs_f64(), "o", "\r\n\u{1b}[33m● 录像达到单次上限，会话到此结束。\u{1b}[0m\r\n"]).to_string();
        }
        if let Err(e) = self.line(&event) {
            tracing::warn!("plus term: recording stopped: {e}");
            self.full = true;
        }
    }

    fn flush_if_due(&mut self) {
        if self.flushed.elapsed() >= Duration::from_secs(1) {
            if let Err(e) = self.file.flush() {
                tracing::warn!("plus term: recording stopped: {e}");
                self.full = true;
            }
            self.flushed = Instant::now();
        }
    }
}

// ── Reaching the agent ──────────────────────────────────────────────────

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
type Wire = tokio_tungstenite::WebSocketStream<Box<dyn Io>>;

/// What the agent expects in a terminal ticket (see its `routes/terminal.rs`).
#[derive(serde::Serialize)]
struct Ticket<'a> {
    sub: &'a str,
    purpose: &'a str,
    exp: usize,
    record: bool,
    scope: &'a str,
}

/// Accept exactly the certificate the node reported when it joined.
#[derive(Debug)]
struct Pinned {
    expected: String,
    provider: std::sync::Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        use sha2::{Digest, Sha256};
        use subtle::ConstantTimeEq;
        let actual = hex::encode(Sha256::digest(end_entity.as_ref()));
        if actual.as_bytes().ct_eq(self.expected.as_bytes()).into() {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("agent certificate is not the pinned one".into()))
        }
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &rustls::pki_types::CertificateDer<'_>, dss: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &rustls::pki_types::CertificateDer<'_>, dss: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// Where a node's agent is, taken apart: `(tls, host, port)`.
fn agent_address(url: &str) -> Option<(bool, String, u16)> {
    let u = url::Url::parse(url).ok()?;
    let tls = match u.scheme() {
        "https" => true,
        "http" => false,
        _ => return None,
    };
    let host = u.host_str()?.trim_start_matches('[').trim_end_matches(']').to_string();
    Some((tls, host, u.port_or_known_default()?))
}

struct Target {
    name: String,
    is_local: bool,
    url: Option<String>,
    fingerprint: Option<String>,
}

async fn target(state: &AppState, id: Uuid) -> Result<Target, String> {
    let row: Option<(String, bool, Option<String>, Option<String>, String)> = sqlx::query_as("SELECT name, is_local, agent_url, cert_fingerprint, status FROM servers WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| format!("读取节点失败：{e}"))?;
    let Some((name, is_local, url, fingerprint, status)) = row else {
        return Err("没有这个节点".into());
    };
    if !is_local && status != "online" {
        return Err(format!("节点 {name} 当前不在线，连不上它的终端"));
    }
    Ok(Target { name, is_local, url, fingerprint })
}

/// One attempt to open the agent's terminal socket.
async fn dial_once(state: &AppState, id: Uuid, t: &Target, email: &str, cols: u16, rows: u16) -> Result<Wire, (bool, String)> {
    let fail = |m: String| (false, m);
    let agent = state.agents.for_server(id).await.map_err(|e| fail(format!("连不上节点 {}：{e}", t.name)))?;
    let ticket = Ticket { sub: email, purpose: "terminal", exp: (chrono::Utc::now().timestamp() + 60) as usize, record: false, scope: "@server" };
    let token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &ticket, &jsonwebtoken::EncodingKey::from_secret(agent.token().await.as_bytes())).map_err(|e| fail(format!("签发终端票据失败：{e}")))?;
    let query = format!("/terminal/ws?token={token}&domain=&cols={cols}&rows={rows}");

    let (stream, authority): (Box<dyn Io>, String) = if t.is_local {
        let s = tokio::net::UnixStream::connect(&state.config.agent_socket).await.map_err(|e| fail(format!("连不上本机的节点代理：{e}")))?;
        (Box::new(s), "localhost".to_string())
    } else {
        let Some((tls, host, port)) = t.url.as_deref().and_then(agent_address) else {
            return Err(fail(format!("节点 {} 没有可用的代理地址", t.name)));
        };
        let tcp = tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect((host.as_str(), port)))
            .await
            .map_err(|_| fail(format!("连接节点 {} 超时（{host}:{port}）", t.name)))?
            .map_err(|e| fail(format!("连不上节点 {}（{host}:{port}）：{e}", t.name)))?;
        let _ = tcp.set_nodelay(true);
        let authority = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
        if tls {
            // Without the certificate the node reported there is nothing to check the
            // other end against, and a root shell is not sent to an unchecked end.
            let Some(fp) = t.fingerprint.clone().filter(|f| !f.is_empty()) else {
                return Err(fail(format!("节点 {} 还没有上报证书指纹，暂时不能开终端；等它下一次上报（约一分钟）后再试", t.name)));
            };
            let verifier = Pinned { expected: fp.to_ascii_lowercase(), provider: std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider()) };
            let config = rustls::ClientConfig::builder().dangerous().with_custom_certificate_verifier(std::sync::Arc::new(verifier)).with_no_client_auth();
            let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|_| fail(format!("节点 {} 的地址不合法", t.name)))?;
            let s = tokio::time::timeout(Duration::from_secs(10), tokio_rustls::TlsConnector::from(std::sync::Arc::new(config)).connect(name, tcp))
                .await
                .map_err(|_| fail(format!("和节点 {} 建立加密连接超时", t.name)))?
                .map_err(|e| fail(format!("节点 {} 的证书和记录的不一致，或加密连接失败：{e}", t.name)))?;
            (Box::new(s), authority)
        } else {
            (Box::new(tcp), authority)
        }
    };

    let request = format!("ws://{authority}{query}").into_client_request().map_err(|e| fail(format!("终端请求不合法：{e}")))?;
    match tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::client_async(request, stream)).await {
        Err(_) => Err(fail(format!("节点 {} 没有应答终端请求", t.name))),
        Ok(Ok((wire, _))) => Ok(wire),
        // The agent takes one new terminal a second; a moment later it will.
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 429 => Err((true, format!("节点 {} 正忙，请稍后再试", t.name))),
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 401 => Err(fail(format!("节点 {} 不认面板的票据：面板记录的节点令牌和节点上的不一致，请在节点详情里重新获取接入命令", t.name))),
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 503 => Err(fail(format!("节点 {} 上打开的终端太多了，先关掉几个", t.name))),
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 404 => Err(fail(format!("节点 {} 的代理程序没有终端功能，请先升级它", t.name))),
        Ok(Err(e)) => Err(fail(format!("节点 {} 拒绝了终端请求：{e}", t.name))),
    }
}

async fn dial(state: &AppState, id: Uuid, t: &Target, email: &str, cols: u16, rows: u16) -> Result<Wire, String> {
    let mut tries = 0;
    loop {
        match dial_once(state, id, t, email, cols, rows).await {
            Ok(w) => return Ok(w),
            Err((true, _)) if tries < 3 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(1100)).await;
            }
            Err((_, m)) => return Err(m),
        }
    }
}

// ── The session ─────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct Open {
    /// A node's id, or `local` for the panel's own machine.
    server: String,
    cols: Option<u16>,
    rows: Option<u16>,
}

/// The host of an `Origin` or `Host` value, without scheme and port.
fn host_name(v: &str) -> String {
    let v = v.split_once("://").map(|(_, h)| h).unwrap_or(v);
    let v = match v.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(rest),
        None => v.rsplit_once(':').filter(|(_, p)| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).map(|(h, _)| h).unwrap_or(v),
    };
    v.to_ascii_lowercase()
}

/// A page of another site must not open a shell with the admin's cookie. The
/// cookie is `SameSite=Lax` already; this is the second lock. A client that
/// sends no `Origin` is not a browser page.
fn same_site(headers: &HeaderMap) -> bool {
    let name = host_name;
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    ["x-forwarded-host", "host"].iter().filter_map(|h| headers.get(*h).and_then(|v| v.to_str().ok())).any(|h| name(h) == name(origin))
}

async fn refuse(mut socket: WebSocket, why: &str) {
    let _ = socket.send(Message::Text(format!("\r\n\x1b[33m● {why}\x1b[0m\r\n").into())).await;
    let _ = socket.send(Message::Close(Some(CloseFrame { code: REFUSED, reason: "refused".into() }))).await;
}

async fn ws(State(state): State<AppState>, AdminUser(claims): AdminUser, headers: HeaderMap, Query(q): Query<Open>, upgrade: WebSocketUpgrade) -> Response {
    if !same_site(&headers) {
        return err(StatusCode::FORBIDDEN, "跨站的终端请求已拒绝").into_response();
    }
    let ip = headers.get("x-real-ip").and_then(|v| v.to_str().ok()).unwrap_or("").chars().take(64).collect::<String>();
    upgrade.max_message_size(1 << 20).on_upgrade(move |socket| session(state, claims, q, ip, socket))
}

/// Why a server shell may not be opened right now, if so.
async fn closed(state: &AppState) -> Option<&'static str> {
    if crate::routes::terminal::terminals_locked_down(&state.db).await {
        return Some("面板处于锁定状态，终端已停用；管理员在「安全 → 锁定」里解除后才能使用。");
    }
    let off: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = 'server_terminal_disabled'").fetch_optional(&state.db).await.unwrap_or(None);
    if off.is_some_and(|r| r.0 == "true") {
        return Some("这个面板关掉了服务器终端（面板设置 → 安全 → 服务器终端）。");
    }
    None
}

struct Slot;
impl Slot {
    fn take() -> Option<Self> {
        let mut n = OPEN.load(Ordering::SeqCst);
        loop {
            if n >= MAX_SESSIONS {
                return None;
            }
            match OPEN.compare_exchange(n, n + 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return Some(Slot),
                Err(now) => n = now,
            }
        }
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        OPEN.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn session(state: AppState, claims: Claims, q: Open, ip: String, socket: WebSocket) {
    if let Some(why) = closed(&state).await {
        return refuse(socket, why).await;
    }
    let Some(_slot) = Slot::take() else {
        return refuse(socket, "同时打开的节点终端太多了，先关掉几个再试。").await;
    };
    let (cols, rows) = (q.cols.unwrap_or(80).clamp(20, 500), q.rows.unwrap_or(24).clamp(5, 200));
    let found: Option<(Uuid,)> = match q.server.as_str() {
        "local" => sqlx::query_as("SELECT id FROM servers WHERE is_local LIMIT 1").fetch_optional(&state.db).await.unwrap_or(None),
        other => Uuid::parse_str(other).ok().map(|id| (id,)),
    };
    let Some((server,)) = found else {
        return refuse(socket, "没有这个节点").await;
    };
    let t = match target(&state, server).await {
        Ok(t) => t,
        Err(why) => return refuse(socket, &why).await,
    };
    let wire = match dial(&state, server, &t, &claims.email, cols, rows).await {
        Ok(w) => w,
        Err(why) => return refuse(socket, &why).await,
    };

    let id = Uuid::new_v4();
    let record = crate::services::security_hardening::get_setting_bool(&state.db, "security_session_recording", true).await;
    let cast = if record {
        match Cast::create(id, &format!("{}@{}", claims.email, t.name), cols, rows) {
            Ok(c) => Some(c),
            Err(e) => {
                // An audit that silently records nothing is worse than no shell.
                tracing::error!("plus term: cannot write the recording: {e}");
                return refuse(socket, &format!("面板写不了终端录像（{DIR}：{e}），为了不留下没有记录的会话，没有打开终端。")).await;
            }
        }
    } else {
        None
    };
    if let Err(e) = sqlx::query("INSERT INTO plus_term_sessions (id, user_id, email, server_id, server_name, client_ip, cols, lines, recorded) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)")
        .bind(id)
        .bind(claims.sub)
        .bind(&claims.email)
        .bind(server)
        .bind(&t.name)
        .bind(&ip)
        .bind(cols as i32)
        .bind(rows as i32)
        .bind(cast.is_some())
        .execute(&state.db)
        .await
    {
        tracing::error!("plus term: cannot write the session: {e}");
        if cast.is_some() {
            let _ = std::fs::remove_file(format!("{DIR}/{id}.cast"));
        }
        return refuse(socket, "面板写不了终端的审计记录，没有打开终端。").await;
    }
    audit(&state, &claims, Some(server), "plus.terminal.open", "server", &t.name).await;

    let (ended_by, bytes_out, commands, cast_bytes) = pump(&state, id, socket, wire, cast).await;
    let _ = sqlx::query("UPDATE plus_term_sessions SET ended_at = NOW(), ended_by = $2, bytes_out = $3, commands = $4, cast_bytes = $5 WHERE id = $1")
        .bind(id)
        .bind(ended_by)
        .bind(bytes_out as i64)
        .bind(commands)
        .bind(cast_bytes as i64)
        .execute(&state.db)
        .await;
}

/// Carry everything both ways until one side is done. Gives back why it ended,
/// the bytes shown, the commands kept and the size of the recording.
async fn pump(state: &AppState, id: Uuid, mut browser: WebSocket, mut agent: Wire, mut cast: Option<Cast>) -> (&'static str, u64, i32, u64) {
    let started = Instant::now();
    let (mut keys, mut echo, mut sent) = (Keys::default(), Echo::default(), Vec::<Sent>::new());
    let (mut bytes_out, mut commands) = (0u64, 0i32);
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let mut beats = 0u32;
    let (mut alive, mut typed) = (Instant::now(), Instant::now());

    let ended_by = loop {
        let mut lines = Vec::new();
        let ended: Option<&'static str> = tokio::select! {
            from_browser = browser.recv() => match from_browser {
                Some(Ok(Message::Text(text))) => {
                    alive = Instant::now();
                    typed = alive;
                    let v: Value = serde_json::from_str(text.as_str()).unwrap_or(Value::Null);
                    match v["type"].as_str() {
                        Some("input") => keys.feed(v["data"].as_str().unwrap_or(""), echo.at(), started.elapsed(), &mut sent),
                        Some("resize") => {
                            if let (Some(c), Some(r), Some(cast)) = (v["cols"].as_u64(), v["rows"].as_u64(), cast.as_mut()) {
                                cast.event(started.elapsed(), "r", &format!("{c}x{r}"));
                            }
                        }
                        // Anything else the agent takes as raw keys.
                        _ => keys.feed(text.as_str(), echo.at(), started.elapsed(), &mut sent),
                    }
                    lines = settle(&mut sent, &echo, started.elapsed(), false);
                    agent.send(tungstenite::Message::text(text.as_str())).await.err().map(|_| "node")
                }
                Some(Ok(Message::Close(_))) | None => Some("user"),
                Some(Ok(_)) => None,
                Some(Err(_)) => Some("user"),
            },
            from_agent = agent.next() => match from_agent {
                Some(Ok(m @ (tungstenite::Message::Text(_) | tungstenite::Message::Binary(_)))) => {
                    let text = match &m {
                        tungstenite::Message::Text(t) => t.as_str().to_string(),
                        tungstenite::Message::Binary(b) => String::from_utf8_lossy(b).into_owned(),
                        _ => String::new(),
                    };
                    alive = Instant::now();
                    bytes_out += text.len() as u64;
                    echo.feed(&text);
                    if let Some(cast) = cast.as_mut() {
                        cast.event(started.elapsed(), "o", &text);
                    }
                    lines = settle(&mut sent, &echo, started.elapsed(), false);
                    let out = match m {
                        tungstenite::Message::Binary(b) => Message::Binary(b),
                        _ => Message::Text(text.into()),
                    };
                    browser.send(out).await.err().map(|_| "user")
                }
                Some(Ok(tungstenite::Message::Close(_))) | None => Some("node"),
                Some(Ok(_)) => None,
                Some(Err(_)) => Some("node"),
            },
            _ = tick.tick() => {
                beats += 1;
                lines = settle(&mut sent, &echo, started.elapsed(), false);
                if let Some(cast) = cast.as_mut() {
                    cast.flush_if_due();
                }
                if started.elapsed() > SESSION_MAX || alive.elapsed() > IDLE_MAX || typed.elapsed() > UNATTENDED_MAX {
                    Some("timeout")
                } else if beats % 20 == 0 && closed(state).await.is_some() {
                    let _ = browser.send(Message::Text("\r\n\x1b[33m● 管理员停用了终端，会话已结束。\x1b[0m\r\n".into())).await;
                    Some("lockdown")
                } else if beats % 25 == 0 {
                    // The proxy in front drops a connection that is silent for five minutes.
                    browser.send(Message::Ping(Vec::new().into())).await.err().map(|_| "user")
                } else {
                    None
                }
            }
        };
        commands = keep(state, id, lines, commands).await;
        if let Some(why) = ended {
            break why;
        }
        // The recording is full or cannot be written any more: what follows would
        // be a session nobody can replay, so there is none.
        if cast.as_ref().is_some_and(|c| c.full) {
            let _ = browser.send(Message::Text(format!("\r\n\x1b[33m● 录像达到单次上限（{} MB）或写不进去了，为了不留下没有录像的操作，会话已结束。重新连接会开始一段新的录像。\x1b[0m\r\n", CAST_MAX / 1024 / 1024).into())).await;
            break "recording";
        }
    };

    commands = keep(state, id, settle(&mut sent, &echo, started.elapsed(), true), commands).await;
    let _ = agent.close(None).await;
    let _ = browser.send(Message::Close(None)).await;
    let cast_bytes = cast.map(|mut c| {
        let _ = c.file.flush();
        c.written
    });
    (ended_by, bytes_out, commands, cast_bytes.unwrap_or(0))
}

async fn keep(state: &AppState, id: Uuid, lines: Vec<(Duration, String)>, mut count: i32) -> i32 {
    for (at, line) in lines {
        if count >= MAX_COMMANDS {
            break;
        }
        if sqlx::query("INSERT INTO plus_term_cmds (session_id, at_ms, line) VALUES ($1, $2, $3)").bind(id).bind(at.as_millis() as i64).bind(&line).execute(&state.db).await.is_ok() {
            count += 1;
        }
    }
    count
}

// ── The audit ───────────────────────────────────────────────────────────

/// Upstream's own way to a root shell (its Terminal page, or the API) hands the
/// browser a ticket for the panel machine's agent and is not relayed here. The
/// audit knows of it all the same: who was given the ticket, and when. What the
/// screen showed is what the agent recorded on that machine.
pub async fn direct(db: &sqlx::PgPool, user: Uuid, email: &str, scope: &str, server: Uuid) {
    if scope != "@server" {
        return;
    }
    let name: Option<(String,)> = sqlx::query_as("SELECT name FROM servers WHERE id = $1").bind(server).fetch_optional(db).await.unwrap_or(None);
    if let Err(e) = sqlx::query("INSERT INTO plus_term_sessions (id, user_id, email, server_id, server_name, ended_at, ended_by) VALUES ($1, $2, $3, $4, $5, NOW(), 'direct')")
        .bind(Uuid::new_v4())
        .bind(user)
        .bind(email)
        .bind(server)
        .bind(name.map(|n| n.0).unwrap_or_default())
        .execute(db)
        .await
    {
        tracing::error!("plus term: cannot write the direct session: {e}");
    }
}

#[derive(Deserialize)]
struct ListQuery {
    server: Option<Uuid>,
    q: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn sessions(State(state): State<AppState>, AdminUser(_claims): AdminUser, Query(q): Query<ListQuery>) -> R {
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let offset = q.offset.unwrap_or(0).max(0);
    let find = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")));
    const WHERE: &str = "($1::uuid IS NULL OR s.server_id = $1) AND ($2::text IS NULL OR s.email ILIKE $2 OR s.server_name ILIKE $2 OR s.client_ip ILIKE $2 \
         OR EXISTS (SELECT 1 FROM plus_term_cmds c WHERE c.session_id = s.id AND c.line ILIKE $2))";
    let rows: Vec<(Uuid, String, Option<Uuid>, String, String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>, String, i64, i32, bool, i64)> = sqlx::query_as(&format!(
        "SELECT s.id, s.email, s.server_id, s.server_name, s.client_ip, s.started_at, s.ended_at, s.ended_by, s.bytes_out, s.commands, s.recorded, s.cast_bytes \
         FROM plus_term_sessions s WHERE {WHERE} ORDER BY s.started_at DESC LIMIT $3 OFFSET $4"
    ))
    .bind(q.server)
    .bind(&find)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await
    .map_err(|e| internal_error("term sessions", e))?;
    let total: (i64,) = sqlx::query_as(&format!("SELECT COUNT(*) FROM plus_term_sessions s WHERE {WHERE}")).bind(q.server).bind(&find).fetch_one(&state.db).await.map_err(|e| internal_error("term sessions", e))?;
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(id, email, server_id, server_name, client_ip, started_at, ended_at, ended_by, bytes_out, commands, recorded, cast_bytes)| {
            json!({ "id": id, "email": email, "server_id": server_id, "server_name": server_name, "client_ip": client_ip, "started_at": started_at, "ended_at": ended_at,
                "ended_by": ended_by, "bytes_out": bytes_out, "commands": commands, "recorded": recorded && std::path::Path::new(&format!("{DIR}/{id}.cast")).is_file(), "cast_bytes": cast_bytes })
        })
        .collect();
    Ok(Json(json!({ "sessions": list, "total": total.0 })))
}

async fn session_commands(State(state): State<AppState>, AdminUser(_claims): AdminUser, Path(id): Path<Uuid>) -> R {
    let rows: Vec<(i64, String)> = sqlx::query_as("SELECT at_ms, line FROM plus_term_cmds WHERE session_id = $1 ORDER BY id").bind(id).fetch_all(&state.db).await.map_err(|e| internal_error("term commands", e))?;
    Ok(Json(json!({ "commands": rows.into_iter().map(|(at_ms, line)| json!({ "at_ms": at_ms, "line": line })).collect::<Vec<_>>() })))
}

fn cast_response(bytes: Vec<u8>, name: &str) -> Response {
    ([(header::CONTENT_TYPE, "application/x-asciicast; charset=utf-8".to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")), (header::CACHE_CONTROL, "no-store".to_string())], bytes).into_response()
}

/// The recording itself. Watching one is written down too: it shows everything
/// that was on that screen.
async fn session_cast(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(id): Path<Uuid>) -> Result<Response, ApiError> {
    let row: Option<(Option<Uuid>, String, String)> = sqlx::query_as("SELECT server_id, server_name, email FROM plus_term_sessions WHERE id = $1").bind(id).fetch_optional(&state.db).await.map_err(|e| internal_error("term cast", e))?;
    let Some((server_id, server_name, email)) = row else {
        return Err(err(StatusCode::NOT_FOUND, "没有这次会话"));
    };
    let bytes = tokio::fs::read(format!("{DIR}/{id}.cast")).await.map_err(|_| err(StatusCode::NOT_FOUND, "这次会话没有录像：当时关掉了会话录像，或录像已按保留期限清理"))?;
    audit(&state, &claims, server_id, "plus.terminal.replay", "server", &format!("{email}@{server_name}")).await;
    Ok(cast_response(bytes, &format!("{id}.cast")))
}

/// What the node's own agent recorded: the sessions dialled directly, which are
/// the site shells. They exist on the panel's machine only.
async fn node_recordings(AdminUser(_claims): AdminUser) -> R {
    let list = tokio::task::spawn_blocking(|| {
        let mut list = Vec::new();
        for entry in std::fs::read_dir(NODE_DIR).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(meta) = entry.metadata() else { continue };
            if !name.ends_with(".cast") || !meta.is_file() {
                continue;
            }
            // The first line says who and where; a file can be large, so read just that.
            let mut head = String::new();
            if let Ok(f) = std::fs::File::open(entry.path()) {
                use std::io::{BufRead, Read};
                let _ = std::io::BufReader::new(f.take(8192)).read_line(&mut head);
            }
            let head: Value = serde_json::from_str(&head).unwrap_or(Value::Null);
            list.push(json!({ "file": name, "size": meta.len(), "title": head["title"], "timestamp": head["timestamp"], "width": head["width"], "height": head["height"] }));
        }
        list.sort_by_key(|v| std::cmp::Reverse(v["timestamp"].as_i64().unwrap_or(0)));
        list.truncate(500);
        list
    })
    .await
    .unwrap_or_default();
    Ok(Json(json!({ "recordings": list })))
}

async fn node_cast(State(state): State<AppState>, AdminUser(claims): AdminUser, Path(file): Path<String>) -> Result<Response, ApiError> {
    let file = seg(&file)?;
    if !file.ends_with(".cast") {
        return Err(err(StatusCode::BAD_REQUEST, "参数不合法"));
    }
    let bytes = tokio::fs::read(format!("{NODE_DIR}/{file}")).await.map_err(|_| err(StatusCode::NOT_FOUND, "没有这个录像"))?;
    audit(&state, &claims, None, "plus.terminal.replay", "recording", file).await;
    Ok(cast_response(bytes, file))
}

async fn number(db: &sqlx::PgPool, key: &str, default: i64) -> i64 {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = $1").bind(key).fetch_optional(db).await.unwrap_or(None);
    row.and_then(|r| r.0.parse().ok()).unwrap_or(default)
}

#[derive(Deserialize)]
struct Preview {
    /// "What if the limit were this many MB": how many recordings would go.
    max_mb: Option<i64>,
}

async fn settings_get(State(state): State<AppState>, AdminUser(_claims): AdminUser, Query(p): Query<Preview>) -> R {
    if let Some(mb) = p.max_mb {
        return Ok(Json(json!({ "would_drop": over_size(&state.db, mb.clamp(100, 1_000_000) * 1024 * 1024).await.len(), "protect_days": PROTECT_DAYS })));
    }
    let used: (Option<i64>, i64) = sqlx::query_as("SELECT SUM(cast_bytes) FILTER (WHERE recorded)::int8, COUNT(*) FROM plus_term_sessions").fetch_one(&state.db).await.map_err(|e| internal_error("term settings", e))?;
    Ok(Json(json!({
        "keep_days": number(&state.db, KEEP_DAYS_KEY, KEEP_DAYS).await,
        "max_mb": number(&state.db, MAX_MB_KEY, MAX_MB).await,
        "recording": crate::services::security_hardening::get_setting_bool(&state.db, "security_session_recording", true).await,
        "used_bytes": used.0.unwrap_or(0),
        "sessions": used.1,
        "dir": DIR,
        "protect_days": PROTECT_DAYS,
    })))
}

#[derive(Deserialize)]
struct SettingsBody {
    keep_days: i64,
    max_mb: i64,
}

async fn settings_put(State(state): State<AppState>, AdminUser(claims): AdminUser, Json(body): Json<SettingsBody>) -> R {
    if !(0..=3650).contains(&body.keep_days) {
        return Err(err(StatusCode::BAD_REQUEST, "保留天数应在 0 到 3650 之间（0 表示一直保留）"));
    }
    if !(100..=1_000_000).contains(&body.max_mb) {
        return Err(err(StatusCode::BAD_REQUEST, "录像总容量应在 100 MB 到 1000000 MB 之间"));
    }
    for (key, value) in [(KEEP_DAYS_KEY, body.keep_days), (MAX_MB_KEY, body.max_mb)] {
        sqlx::query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
            .bind(key)
            .bind(value.to_string())
            .execute(&state.db)
            .await
            .map_err(|e| internal_error("term settings", e))?;
    }
    audit(&state, &claims, None, "plus.terminal.settings", "terminal", &format!("保留 {} 天，上限 {} MB", body.keep_days, body.max_mb)).await;
    Ok(Json(json!({ "ok": true })))
}

/// Drop what is past the keeping time, and the oldest recordings once all of
/// them together are over the size the admin allows. The record of a session
/// whose recording went for size stays.
pub async fn tidy(db: &sqlx::PgPool) {
    let days = number(db, KEEP_DAYS_KEY, KEEP_DAYS).await;
    if days > 0 {
        let old: Vec<(Uuid,)> = sqlx::query_as("DELETE FROM plus_term_sessions WHERE ended_at IS NOT NULL AND started_at < NOW() - make_interval(days => $1) RETURNING id").bind(days as i32).fetch_all(db).await.unwrap_or_default();
        for (id,) in old {
            let _ = tokio::fs::remove_file(format!("{DIR}/{id}.cast")).await;
        }
    }
    let max = number(db, MAX_MB_KEY, MAX_MB).await.max(100) * 1024 * 1024;
    for id in over_size(db, max).await {
        let _ = tokio::fs::remove_file(format!("{DIR}/{id}.cast")).await;
        let _ = sqlx::query("UPDATE plus_term_sessions SET recorded = FALSE, cast_bytes = 0 WHERE id = $1").bind(id).execute(db).await;
    }
}

/// The recordings that go when all of them together may take `max` bytes: the
/// oldest ones beyond that size, except those of the last [`PROTECT_DAYS`] days.
async fn over_size(db: &sqlx::PgPool, max: i64) -> Vec<Uuid> {
    let kept: Vec<(Uuid, i64, bool)> = sqlx::query_as("SELECT id, cast_bytes, started_at > NOW() - make_interval(days => $1) FROM plus_term_sessions WHERE recorded AND ended_at IS NOT NULL ORDER BY started_at DESC").bind(PROTECT_DAYS as i32).fetch_all(db).await.unwrap_or_default();
    drop_for_size(&kept, max)
}

/// `(id, bytes, young)` newest first → the ids to drop.
fn drop_for_size(kept: &[(Uuid, i64, bool)], max: i64) -> Vec<Uuid> {
    let mut sum = 0i64;
    kept.iter()
        .filter_map(|(id, bytes, young)| {
            sum += bytes;
            (sum > max && !young).then_some(*id)
        })
        .collect()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plus/terminal/ws", get(ws))
        .route("/api/plus/terminal/sessions", get(sessions))
        .route("/api/plus/terminal/sessions/{id}/commands", get(session_commands))
        .route("/api/plus/terminal/sessions/{id}/cast", get(session_cast))
        .route("/api/plus/terminal/recordings", get(node_recordings))
        .route("/api/plus/terminal/recordings/{file}/cast", get(node_cast))
        .route("/api/plus/terminal/settings", get(settings_get).put(settings_put))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_smaller_size_limit_drops_old_recordings_and_never_last_weeks() {
        let id = |n: u128| Uuid::from_u128(n);
        // Newest first: two of this week, then two older ones, 10 bytes each.
        let kept = [(id(1), 10, true), (id(2), 10, true), (id(3), 10, false), (id(4), 10, false)];
        assert_eq!(drop_for_size(&kept, 100), Vec::<Uuid>::new());
        assert_eq!(drop_for_size(&kept, 25), [id(3), id(4)]);
        // Even a limit of nothing leaves this week's alone.
        assert_eq!(drop_for_size(&kept, 0), [id(3), id(4)]);
    }

    fn typed(script: &[(&str, &str)]) -> Vec<String> {
        // Each step: what was typed, then what the terminal printed back.
        let (mut keys, mut echo, mut sent, mut out) = (Keys::default(), Echo::default(), Vec::new(), Vec::new());
        let at = Duration::from_secs(1);
        for (input, output) in script {
            keys.feed(input, echo.at(), at, &mut sent);
            echo.feed(output);
            out.extend(settle(&mut sent, &echo, at, false));
        }
        out.extend(settle(&mut sent, &echo, at, true));
        out.into_iter().map(|(_, l)| l).collect()
    }

    #[test]
    fn typed_lines_come_back_as_commands() {
        assert_eq!(typed(&[("l", "l"), ("s", "s"), (" -la", " -la"), ("\r", "\r\ntotal 0\r\n$ ")]), ["ls -la"]);
        // Backspace, Ctrl-U and Ctrl-W edit the line; Ctrl-C throws it away.
        assert_eq!(typed(&[("lss\x7f", "lss\x08 \x08"), ("\r", "\r\n")]), ["ls"]);
        assert_eq!(typed(&[("rm -rf /\x15", "rm -rf /"), ("whoami\r", "whoami\r\nroot\r\n")]), ["whoami"]);
        assert_eq!(typed(&[("cat /etc/passwd\x17", "cat /etc/passwd\x08\x08\x08\x08\x08\x08\x08\x08\x08\x08\x08\x1b[K"), ("hosts\r", "hosts\r\n")]), ["cat hosts"]);
        // A terminal that redraws differently: the line is still known by what was typed.
        assert_eq!(typed(&[("cat /etc/passwd\x17", "cat /etc/passwd"), ("hosts\r", "hosts\r\n")]), ["cat hosts"]);
        // A slip corrected at the very start.
        assert_eq!(typed(&[("sl\x7f\x7f", "sl\x08 \x08\x08 \x08"), ("ls -la\r", "ls -la\r\n")]), ["ls -la"]);
        assert_eq!(typed(&[("rm -rf /\x03", "rm -rf /^C\r\n$ "), ("id\r", "id\r\n")]), ["id"]);
    }

    #[test]
    fn a_pasted_line_is_found_when_its_echo_comes_later() {
        assert_eq!(typed(&[("docker ps\r", ""), ("", "docker ps\r\nCONTAINER ID\r\n")]), ["docker ps"]);
        assert_eq!(typed(&[("\x1b[200~echo a\x1b[201~\r", ""), ("", "\x1b[?2004lecho a\r\na\r\n")]), ["echo a"]);
    }

    #[test]
    fn what_was_not_echoed_is_not_kept() {
        // sudo asks, the password is typed blind: only the fact is noted.
        let lines = typed(&[("sudo -i\r", "sudo -i\r\n[sudo] password for bob: "), ("hunter2secret\r", "\r\n# ")]);
        assert_eq!(lines, ["sudo -i", HIDDEN]);
        assert!(!lines.join("\n").contains("hunter2"));
        // Output from before the line was typed does not count as its echo.
        assert_eq!(typed(&[("", "secret123 was shown earlier"), ("secret123\r", "\r\n")]), [HIDDEN]);
    }

    #[test]
    fn history_and_completion_are_marked() {
        assert_eq!(typed(&[("\x1b[A\r", "systemctl restart nginx\r\n")]), [FROM_HISTORY]);
        assert_eq!(typed(&[("\x1bOA\r", "ls\r\n")]), [FROM_HISTORY]);
        let l = typed(&[("cat /etc/ho\t", "cat /etc/hosts"), ("\r", "\r\n")]);
        assert!(l[0].starts_with("cat /etc/ho") && l[0].contains("Tab"), "{l:?}");
        // Arrow keys that move the cursor are not text.
        assert_eq!(typed(&[("ls\x1b[D\x1b[C\r", "ls\r\n")]), ["ls"]);
    }

    #[test]
    fn colours_in_the_output_do_not_hide_an_echo() {
        let mut e = Echo::default();
        e.feed("\x1b[1;32mroot@n1\x1b[0m:~# \x1b]0;title\x07d\x1b[0mf -h\r\n");
        assert!(e.shows("df -h", 0));
        assert!(!e.shows("title", 0));
        assert!(!e.shows("df -h", e.at()));
    }

    #[test]
    fn the_agent_address_is_taken_apart() {
        assert_eq!(agent_address("https://203.0.113.7:9443"), Some((true, "203.0.113.7".into(), 9443)));
        assert_eq!(agent_address("https://node.example.com"), Some((true, "node.example.com".into(), 443)));
        assert_eq!(agent_address("http://127.0.0.1:9000/"), Some((false, "127.0.0.1".into(), 9000)));
        assert_eq!(agent_address("https://[2001:db8::1]:9443"), Some((true, "2001:db8::1".into(), 9443)));
        assert_eq!(agent_address("ftp://x"), None);
        assert_eq!(agent_address("nonsense"), None);
    }

    #[test]
    fn only_the_panels_own_pages_may_open_a_shell() {
        let h = |pairs: &[(&'static str, &str)]| {
            let mut m = HeaderMap::new();
            for (k, v) in pairs {
                m.insert(*k, v.parse().unwrap());
            }
            m
        };
        assert!(same_site(&h(&[("host", "panel.example.com"), ("origin", "https://panel.example.com")])));
        assert!(same_site(&h(&[("host", "203.0.113.7"), ("origin", "https://203.0.113.7:8443")])));
        assert!(same_site(&h(&[("host", "127.0.0.1:3080"), ("x-forwarded-host", "panel.example.com"), ("origin", "https://panel.example.com")])));
        assert!(same_site(&h(&[("host", "panel.example.com")])));
        assert!(!same_site(&h(&[("host", "panel.example.com"), ("origin", "https://evil.example.net")])));
        assert!(!same_site(&h(&[("host", "panel.example.com"), ("origin", "https://panel.example.com.evil.net")])));
        assert!(!same_site(&h(&[("host", "panel.example.com"), ("origin", "null")])));
    }
}
