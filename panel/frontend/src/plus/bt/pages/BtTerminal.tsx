// 宝塔式的「终端」页：左边是可以开多个标签的终端，右边是可连接的对象和常用命令。
// 服务器终端（只给管理员）经面板中转：浏览器连面板的 /api/plus/terminal/ws，面板再连那台节点的代理，
// 所以每个节点都能开，会话的时间、来源、命令和屏幕录像都留在面板上（「终端审计」页）。
// 网站终端和原版相同：先向 /api/terminal/token 要一张票据，再直接连本机节点代理的 WebSocket，
// 以网站用户身份进入该网站目录，权限受限。分享链接、SSH 连接信息留在原版页面。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api, ApiError } from "../../../api";
import { listAll } from "../../requests";
import { useAuth } from "../../../context/AuthContext";
import { useServer } from "../../../context/ServerContext";
import { BtBtn, BtConfirm, BtDialog, BtPage, BtRow, errText, useT } from "../kit";

interface Site { id: string; domain: string }
/** site：网站终端的网站编号；node：服务器终端的节点编号。两者有且只有一个。 */
interface Session { key: number; site: string; node: string }
interface Command { label: string; cmd: string }
type State = "connecting" | "on" | "off";
interface Handle { type: (text: string) => void; copy: () => Promise<void>; reconnect: () => void; focus: () => void; find: (text: string, back: boolean) => void }

const IDLE = 30 * 60 * 1000;
const RETRIES = 3;
/** 面板明确拒绝（终端被停用、节点离线、证书不符……）时用的关闭码：原因已经显示出来，重拨没有用 */
const REFUSED = 4403;
const MAX_TABS = 8;
const CMDS_KEY = "dpplus-bt-term-cmds";
const FONT_KEY = "dp-terminal-font"; // 和原版终端共用

const THEME: ITheme = {
  background: "#1d2026", foreground: "#d8dce3", cursor: "#3ecf63", cursorAccent: "#1d2026",
  selectionBackground: "#4a566b88", scrollbarSliderBackground: "#5b657799", scrollbarSliderHoverBackground: "#6d788ccc",
  black: "#3b414d", red: "#f07178", green: "#7fd88f", yellow: "#f2c46d", blue: "#7aa7f7", magenta: "#d59af0", cyan: "#79d5d8", white: "#c8cdd6",
  brightBlack: "#7b8494", brightRed: "#ff8b92", brightGreen: "#9be8a8", brightYellow: "#ffd98a", brightBlue: "#9dbffb", brightMagenta: "#e3b6f7", brightCyan: "#9ae6e8", brightWhite: "#ffffff",
};

/** 输出停在 shell 告别的那一行 */
const GOODBYE = /(^|[\r\n])(exit|logout)[\r\n]+$/;

const loadCommands = (): Command[] => {
  try {
    const v = JSON.parse(localStorage.getItem(CMDS_KEY) || "[]");
    return Array.isArray(v) ? v.filter((c) => typeof c?.label === "string" && typeof c?.cmd === "string") : [];
  } catch {
    return [];
  }
};

/** 一个终端标签。切走时只是藏起来，连接和内容都留着。 */
function Pane({ site, node, active, font, onState, onHandle }: { site: string; node: string; active: boolean; font: number; onState: (s: State) => void; onHandle: (h: Handle | null) => void }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  const fit = useRef<FitAddon | null>(null);
  // 回调和取词函数放 ref 里：它们每次渲染都会变，不该让终端重建
  const cb = useRef({ onState, onHandle, t });
  useEffect(() => {
    cb.current = { onState, onHandle, t };
  });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let gone = false;
    let ws: WebSocket | null = null;
    let attempts = 0;
    let round = 0; // 每次拨号一个新号；旧连接迟到的事件一律不理
    let ended = true; // 没有连接，等用户按回车
    let tail = ""; // 最近的输出
    let typed = ""; // 正在敲的这一行
    let leaving = false; // 刚敲的是 exit、logout 或 Ctrl+D
    let bye: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;

    const x = new XTerm({
      cursorBlink: true, fontSize: 14, lineHeight: 1.2, scrollback: 10000, minimumContrastRatio: 4.5, theme: THEME,
      fontFamily: "'JetBrains Mono', ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, monospace",
    });
    const f = new FitAddon();
    const s = new SearchAddon();
    x.loadAddon(f);
    x.loadAddon(s);
    x.open(el);
    term.current = x;
    fit.current = f;

    const say = (color: number, text: string) => x.writeln(`\r\n\x1b[${color}m● ${text}\x1b[0m`);
    const state = (v: State) => { if (!gone) cb.current.onState(v); };
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => stop(33, cb.current.t("30 分钟没有操作，连接已断开。按回车重新连接。", "Disconnected after 30 idle minutes. Press Enter to reconnect.")), IDLE);
    };
    /** 收掉当前连接，不再自动重连 */
    const stop = (color: number, text: string) => {
      round++;
      clearTimeout(retry);
      clearTimeout(idle);
      clearTimeout(bye);
      ws?.close();
      ws = null;
      ended = true;
      state("off");
      say(color, text);
    };
    const over = () => stop(33, cb.current.t("会话已结束。按回车重新连接。", "Session ended. Press Enter to reconnect."));
    const dial = async () => {
      const mine = ++round;
      const stale = () => gone || mine !== round;
      clearTimeout(retry);
      ws?.close();
      ws = null;
      ended = false;
      tail = "";
      typed = "";
      leaving = false;
      state("connecting");
      try {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        let url: string;
        if (site) {
          const { token, domain } = await api.get<{ token: string; domain: string | null }>(`/terminal/token?site_id=${site}`);
          if (stale()) return;
          url = `${proto}//${window.location.host}/agent/terminal/ws?token=${token}&domain=${encodeURIComponent(domain || "")}&cols=${x.cols}&rows=${x.rows}`;
        } else {
          url = `${proto}//${window.location.host}/api/plus/terminal/ws?server=${node}&cols=${x.cols}&rows=${x.rows}`;
        }
        const sock = new WebSocket(url);
        ws = sock;
        sock.onopen = () => {
          if (stale()) return;
          attempts = 0;
          state("on");
          // 握手期间窗口可能变过大小
          sock.send(JSON.stringify({ type: "resize", cols: x.cols, rows: x.rows }));
          touch();
        };
        sock.onmessage = (e) => {
          if (stale()) return;
          x.write(e.data);
          if (typeof e.data === "string") tail = (tail + e.data).slice(-160);
          // shell 退出后节点代理不会关连接：敲了 exit、只剩下告别的那一行、之后又没了动静，
          // 就当会话结束（还有外层 shell 的话，提示符会马上跟着出来）
          clearTimeout(bye);
          if (leaving && GOODBYE.test(tail)) bye = setTimeout(over, 800);
        };
        sock.onclose = (e) => {
          if (stale()) return;
          // 面板拒绝的：原因它已经写在上面了
          if (e.code === REFUSED) return stop(33, cb.current.t("按回车重试。", "Press Enter to retry."));
          // 用户自己退出的，不要又给连回去
          if (leaving && GOODBYE.test(tail)) return over();
          // 节点代理给每个会话定了 30 分钟上限，到点会先说一句再断开
          if (tail.includes("Session timed out")) return stop(33, cb.current.t("这个会话满 30 分钟了，服务器按上限断开。按回车重新连接；要长时间跑的任务请放进 tmux。", "The server ends every session after 30 minutes. Press Enter to reconnect; use tmux for long jobs."));
          if (attempts >= RETRIES) {
            stop(31, cb.current.t("连接断开，重试 3 次都没有连上。按回车再试。", "Connection lost after 3 attempts. Press Enter to try again."));
            return;
          }
          const wait = Math.min(2000 * 2 ** attempts, 10000);
          attempts++;
          clearTimeout(idle);
          state("connecting");
          say(33, cb.current.t(`连接断开，${wait / 1000} 秒后重连（${attempts}/${RETRIES}）`, `Connection lost, retrying in ${wait / 1000}s (${attempts}/${RETRIES})`));
          retry = setTimeout(() => { void dial(); }, wait);
        };
      } catch (err) {
        if (stale()) return;
        // 403（终端被关掉）和 501（当前选的是远程节点）是面板的答复，不是故障
        const answer = err instanceof ApiError && (err.status === 403 || err.status === 501);
        stop(answer ? 33 : 31, `${errText(err)}${answer ? "" : cb.current.t("。按回车重试。", ". Press Enter to retry.")}`);
      }
    };

    const send = (data: string) => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "input", data }));
      touch();
      for (const ch of data) {
        if (ch === "\r") { leaving = /^\s*(exit|logout)\b/.test(typed); typed = ""; }
        else if (ch === "\x04") leaving = true;
        else if (ch === "\x7f") typed = typed.slice(0, -1);
        else if (ch === "\x03" || ch === "\x15") typed = "";
        else typed += ch;
      }
    };
    x.onData((data) => {
      if (ended) {
        if (data === "\r") { attempts = 0; void dial(); }
        return;
      }
      send(data);
    });
    x.onResize(({ cols, rows }) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows })); });

    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      // 藏起来的标签宽高是 0，不能拿去算行列
      frame = requestAnimationFrame(() => { if (el.clientWidth > 0 && el.clientHeight > 0) f.fit(); });
    });
    ro.observe(el);

    cb.current.onHandle({
      type: (text) => { send(text); x.focus(); },
      copy: () => {
        const b = x.buffer.active;
        const lines: string[] = [];
        for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) || "");
        return navigator.clipboard.writeText(x.getSelection() || lines.join("\n").trimEnd());
      },
      reconnect: () => { attempts = 0; x.focus(); void dial(); },
      focus: () => x.focus(),
      find: (text, back) => {
        const o = { decorations: { matchBackground: "#7a5d1f", matchOverviewRuler: "#f2c46d", activeMatchBackground: "#c2710c", activeMatchColorOverviewRuler: "#ffffff" } };
        if (back) s.findPrevious(text, o);
        else s.findNext(text, o);
      },
    });

    // 等宽字体是网络字体：没到就量格子，列宽会算错
    const ready = document.fonts?.ready ?? Promise.resolve();
    ready.catch(() => {}).then(() => {
      if (gone) return;
      if (el.clientWidth > 0) f.fit();
      void dial();
    });

    return () => {
      gone = true;
      round++;
      clearTimeout(retry);
      clearTimeout(idle);
      clearTimeout(bye);
      cancelAnimationFrame(frame);
      ro.disconnect();
      ws?.close();
      x.dispose();
      term.current = null;
      cb.current.onHandle(null);
    };
  }, [site, node]);

  useEffect(() => {
    if (!term.current) return;
    term.current.options.fontSize = font;
    if (box.current?.clientWidth) fit.current?.fit();
  }, [font]);
  useEffect(() => {
    if (active) term.current?.focus();
  }, [active]);

  return <div className="bt-term-pane" style={{ display: active ? undefined : "none" }}><div ref={box} className="h-full" /></div>;
}

export default function BtTerminal() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [params] = useSearchParams();
  const wanted = params.get("site") || "";
  const wantedNode = params.get("node") || "";
  const { servers, loading: serversLoading } = useServer();
  const localId = servers.find((s) => s.is_local)?.id || "";
  const [sites, setSites] = useState<Site[] | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [active, setActive] = useState(0);
  const [states, setStates] = useState<Record<number, State>>({});
  const [font, setFont] = useState(() => { const n = parseInt(localStorage.getItem(FONT_KEY) || ""); return n >= 10 && n <= 24 ? n : 14; });
  const [side, setSide] = useState<"targets" | "cmds">("targets");
  const [own, setOwn] = useState<Command[]>(loadCommands);
  const [adding, setAdding] = useState<Command | null>(null);
  const [dropping, setDropping] = useState<Command | null>(null);
  const [closing, setClosing] = useState<number | null>(null);
  const [finding, setFinding] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const handles = useRef<Record<number, Handle>>({});
  const next = useRef(1);

  const start = useCallback((site: string, node = "") => {
    const key = next.current++;
    setSessions((old) => [...old, { key, site, node }]);
    setActive(key);
  }, []);

  useEffect(() => {
    listAll<Site>("/sites").then(setSites).catch((e) => { setSites([]); setNote(errText(e)); });
  }, []);
  // 进来就连上：地址里点名的网站或节点；管理员默认本机；其他账号默认自己的第一个网站
  const begun = useRef(false);
  useEffect(() => {
    if (!user || begun.current) return;
    if (wanted) { begun.current = true; start(wanted); return; }
    if (isAdmin) {
      if (serversLoading) return;
      const node = servers.find((s) => s.id === wantedNode)?.id || localId;
      begun.current = true;
      if (node) start("", node);
      return;
    }
    const first = sites?.[0]?.id;
    if (first === undefined) return;
    begun.current = true;
    start(first);
  }, [user, wanted, wantedNode, isAdmin, sites, start, servers, serversLoading, localId]);
  useEffect(() => {
    try { localStorage.setItem(FONT_KEY, String(font)); } catch { /* 存不了就只在本次生效 */ }
  }, [font]);
  useEffect(() => {
    if (!note) return;
    const id = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(id);
  }, [note]);

  if (!user) return null;

  const nameOf = (x: Session) => {
    if (x.site) return sites?.find((s) => s.id === x.site)?.domain || t("网站", "Site");
    const n = servers.find((s) => s.id === x.node);
    return n && !n.is_local ? n.name : t("本机服务器", "Server");
  };
  const session = sessions.find((s) => s.key === active);
  const hand = () => handles.current[active];
  const connected = states[active] === "on";
  const close = (key: number) => {
    const rest = sessions.filter((s) => s.key !== key);
    setSessions(rest);
    setClosing(null);
    if (key === active) setActive(rest.length ? rest[rest.length - 1].key : 0);
  };
  const saveOwn = (list: Command[]) => {
    setOwn(list);
    try { localStorage.setItem(CMDS_KEY, JSON.stringify(list)); } catch { setNote(t("浏览器不让保存，命令只在本次有效", "The browser refused to save; kept for this visit only")); }
  };
  const full = sessions.length >= MAX_TABS;

  // 网站终端是受限的网站用户，systemctl、docker 之类在那里会被拒绝，所以两套分开给
  const builtin: Command[] = session?.site
    ? [
        { label: t("列出文件", "List files"), cmd: "ls -lah" },
        { label: t("目录占用", "Folder size"), cmd: "du -sh ." },
        { label: t("最大的 20 个文件", "Largest files"), cmd: "du -ah . | sort -rh | head -20" },
        { label: t("今天改过的文件", "Changed today"), cmd: "find . -type f -mtime -1" },
        { label: t("PHP 版本", "PHP version"), cmd: "php -v" },
        { label: t("Composer 安装依赖", "Composer install"), cmd: "composer install --no-dev" },
        { label: t("WP-CLI 信息", "WP-CLI info"), cmd: "wp --info" },
      ]
    : [
        { label: t("磁盘使用", "Disk usage"), cmd: "df -h" },
        { label: t("内存使用", "Memory"), cmd: "free -h" },
        { label: t("占用最高的进程", "Top processes"), cmd: "top -bn1 | head -20" },
        { label: t("监听的端口", "Listening ports"), cmd: "ss -lntp" },
        { label: t("检查 Nginx 配置", "Test Nginx"), cmd: "nginx -t" },
        { label: t("重载 Nginx", "Reload Nginx"), cmd: "systemctl reload nginx" },
        { label: t("Nginx 错误日志", "Nginx errors"), cmd: "tail -50 /var/log/nginx/error.log" },
        { label: t("Docker 容器", "Docker containers"), cmd: "docker ps" },
        { label: t("不断线的会话（tmux）", "Persistent session (tmux)"), cmd: "tmux new-session -A -s dockpanel" },
      ];
  const cmdRow = (c: Command, mine: boolean) => (
    <li key={`${mine}:${c.label}:${c.cmd}`} className="bt-term-item">
      <button type="button" className="flex-1 min-w-0 text-left" disabled={!connected} title={t("放进终端，按回车才执行", "Pastes into the terminal; press Enter to run")} onClick={() => hand()?.type(c.cmd)}>
        <span className="block truncate">{c.label}</span>
        <span className="block truncate font-mono text-xs text-dark-300">{c.cmd}</span>
      </button>
      {mine && <button type="button" className="bt-link bt-link-danger" onClick={() => setDropping(c)}>{t("删除", "Remove")}</button>}
    </li>
  );

  return (
    <BtPage>
      <div className="bt-term">
        <div className="bt-term-main">
          <div className="bt-term-tabs" role="tablist">
            {sessions.map((s) => (
              <span key={s.key} className={`bt-term-tab${s.key === active ? " active" : ""}`}>
                <button type="button" role="tab" aria-selected={s.key === active} onClick={() => setActive(s.key)}>
                  <span className={`bt-term-dot ${states[s.key] || "connecting"}`} title={states[s.key] === "on" ? t("已连接", "Connected") : states[s.key] === "off" ? t("已断开", "Disconnected") : t("连接中", "Connecting")} />
                  {nameOf(s)}
                </button>
                <button type="button" aria-label={t(`关闭 ${nameOf(s)}`, `Close ${nameOf(s)}`)} onClick={() => (states[s.key] === "on" ? setClosing(s.key) : close(s.key))}>×</button>
              </span>
            ))}
            {(isAdmin || session) && <button type="button" className="bt-term-new" disabled={full} title={full ? t(`最多同时开 ${MAX_TABS} 个`, `Up to ${MAX_TABS} at a time`) : t("再开一个同样的终端", "Open another")} aria-label={t("新建终端", "New terminal")} onClick={() => start(session?.site ?? "", session?.node || localId)}>+</button>}
            <span className="flex-1" />
            {note && <span role="status" className="bt-term-note">{note}</span>}
            <button type="button" onClick={() => setFont(Math.max(10, font - 1))} aria-label={t("缩小字号", "Smaller")}>A-</button>
            <button type="button" onClick={() => setFont(Math.min(24, font + 1))} aria-label={t("放大字号", "Larger")}>A+</button>
            <button type="button" disabled={!session} onClick={() => setFinding(finding === null ? "" : null)}>{t("查找", "Find")}</button>
            <button type="button" disabled={!session} title={t("有选中就复制选中的，没有就复制全部输出", "Copies the selection, or all output")} onClick={() => { hand()?.copy().then(() => setNote(t("已复制", "Copied"))).catch(() => setNote(t("浏览器不允许复制", "The browser refused to copy"))); }}>{t("复制", "Copy")}</button>
            <button type="button" disabled={!session} onClick={() => hand()?.reconnect()}>{t("重连", "Reconnect")}</button>
          </div>
          {finding !== null && (
            <form className="bt-term-find" onSubmit={(e) => { e.preventDefault(); if (finding) hand()?.find(finding, false); }}>
              <input className="bt-input" autoFocus value={finding} onChange={(e) => setFinding(e.target.value)} placeholder={t("在输出里查找，回车找下一个", "Find in output; Enter for next")} aria-label={t("在输出里查找", "Find in output")} onKeyDown={(e) => { if (e.key === "Escape") { setFinding(null); hand()?.focus(); } }} />
              <BtBtn disabled={!finding} onClick={() => hand()?.find(finding, true)}>{t("上一个", "Previous")}</BtBtn>
              <BtBtn type="submit" disabled={!finding}>{t("下一个", "Next")}</BtBtn>
            </form>
          )}
          <div className="bt-term-body">
            {sessions.map((s) => (
              <Pane key={s.key} site={s.site} node={s.node} active={s.key === active} font={font}
                onState={(v) => setStates((old) => (old[s.key] === v ? old : { ...old, [s.key]: v }))}
                onHandle={(h) => { if (h) handles.current[s.key] = h; else delete handles.current[s.key]; }} />
            ))}
            {sessions.length === 0 && <div className="bt-term-empty">{!isAdmin && sites?.length === 0 ? t("终端会进入你自己的网站目录，但你的账号下还没有网站。", "The terminal opens inside a site you own; none is assigned to you yet.") : t("在右边选一个对象打开终端", "Pick something on the right to open a terminal")}</div>}
          </div>
        </div>

        <aside className="bt-card bt-term-side">
          <div className="bt-term-side-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={side === "targets"} className={side === "targets" ? "active" : undefined} onClick={() => setSide("targets")}>{t("连接对象", "Targets")}</button>
            <button type="button" role="tab" aria-selected={side === "cmds"} className={side === "cmds" ? "active" : undefined} onClick={() => setSide("cmds")}>{t("常用命令", "Commands")}</button>
          </div>
          {side === "targets" ? (
            <ul className="bt-term-list">
              {isAdmin && servers.filter((n) => n.status === "online" || n.is_local).map((n) => (
                <li key={n.id} className="bt-term-item"><button type="button" className="flex-1 min-w-0 text-left" disabled={full} onClick={() => start("", n.id)}><span className="block truncate">{n.is_local ? t("本机服务器", "Server") : n.name}</span><span className="block text-xs text-dark-300">{n.is_local ? t("root，完整权限，会话有记录", "root, full access, recorded") : t(`节点 ${n.ip_address || ""} · root，会话有记录`, `Node ${n.ip_address || ""} · root, recorded`)}</span></button></li>
              ))}
              {isAdmin && servers.filter((n) => n.status !== "online" && !n.is_local).map((n) => (
                <li key={n.id} className="bt-term-item"><span className="flex-1 min-w-0 text-dark-300"><span className="block truncate">{n.name}</span><span className="block text-xs">{n.status === "offline" ? t("节点离线，连不上", "Offline") : t("等待接入", "Pending")}</span></span></li>
              ))}
              {(sites || []).map((s) => <li key={s.id} className="bt-term-item"><button type="button" className="flex-1 min-w-0 text-left" disabled={full} onClick={() => start(s.id)}><span className="block truncate">{s.domain}</span><span className="block text-xs text-dark-300">{t("网站用户，仅限网站目录", "Site user, site folder only")}</span></button></li>)}
            </ul>
          ) : (
            <ul className="bt-term-list">
              {own.map((c) => cmdRow(c, true))}
              {builtin.map((c) => cmdRow(c, false))}
            </ul>
          )}
          <div className="bt-term-side-foot">
            {side === "cmds" && <BtBtn kind="primary" onClick={() => setAdding({ label: "", cmd: "" })}>{t("添加命令", "Add command")}</BtBtn>}
            {isAdmin && <Link className="bt-link" to="/plus/term-audit">{t("终端审计：谁连过、敲了什么、回放", "Terminal audit: sessions, commands, replay")}</Link>}
            <Link className="bt-link" to={`/terminal?view=orig${session?.site ? `&site=${session.site}` : ""}`}>{isAdmin ? t("分享、SSH 信息（原版页面）", "Sharing, SSH info (original page)") : t("录像", "Recording")}</Link>
          </div>
        </aside>
      </div>

      {adding && (
        <BtDialog title={t("添加常用命令", "Add command")} width={520} onClose={() => setAdding(null)}
          footer={<><BtBtn onClick={() => setAdding(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!adding.label.trim() || !adding.cmd.trim()} onClick={() => { saveOwn([...own, { label: adding.label.trim(), cmd: adding.cmd.trim() }]); setAdding(null); }}>{t("保存", "Save")}</BtBtn></>}>
          <BtRow label={t("名称", "Name")} required><input className="bt-input" autoFocus value={adding.label} onChange={(e) => setAdding({ ...adding, label: e.target.value })} /></BtRow>
          <BtRow label={t("命令", "Command")} required hint={t("只存在这个浏览器里，不要写密码。点它时放进终端，按回车才执行。", "Stored in this browser only; do not include passwords. It is pasted, not run.")}><input className="bt-input font-mono" value={adding.cmd} onChange={(e) => setAdding({ ...adding, cmd: e.target.value })} /></BtRow>
        </BtDialog>
      )}
      {dropping && (
        <BtConfirm title={t("删除常用命令", "Remove command")} danger okText={t("删除", "Remove")} onCancel={() => setDropping(null)} onOk={() => { saveOwn(own.filter((c) => c !== dropping)); setDropping(null); }}>
          <p>{t(`确定删除常用命令「${dropping.label}」吗？`, `Remove ${dropping.label}?`)}</p>
        </BtConfirm>
      )}
      {closing !== null && (
        <BtConfirm title={t("关闭终端", "Close terminal")} danger okText={t("关闭", "Close")} onCancel={() => setClosing(null)} onOk={() => close(closing)}>
          <p>{t("这个终端还连着，关闭后里面正在运行的命令会被终止（tmux 里的除外）。", "This terminal is connected; running commands are terminated, except inside tmux.")}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
