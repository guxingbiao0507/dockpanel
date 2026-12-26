// 宝塔式的「消息通知」页：全部/未读两个页签、分类筛选、已读和删除（单条、批量、清空已读）。
// 数据走原版的 /api/notifications；新通知从 /api/notifications/stream 实时推来；
// 自己改动未读数以后发 NOTIF_CHANGE_EVENT，外壳左上角的数字跟着更新。所有角色都能看，各看各的。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { NOTIF_CHANGE_EVENT } from "../../../hooks/useLayoutState";
import { t as tr } from "../../i18n";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Notif { id: string; title: string; message: string; severity: string; category: string; link: string | null; read_at: string | null; created_at: string }
interface Summary { total: number; unread: number; categories: { category: string; total: number; unread: number }[] }
interface Ask { title: string; text: string; ok: string; run: () => Promise<void> }

const PAGE = 200; // 后端一次最多给 200 条
const rowKey = (n: Notif) => n.id;
// link 是没有约束的文本：只跟着站内的绝对路径走，`//` 和 `/\` 开头的会跳出面板
const safeLink = (link: string | null): link is string => !!link && /^\/(?![/\\])/.test(link);
const announce = () => window.dispatchEvent(new Event(NOTIF_CHANGE_EVENT));
const isGone = (e: unknown) => e instanceof ApiError && e.status === 404;

const CATEGORY: Record<string, [string, string]> = {
  deploy: ["部署", "Deploy"], site: ["网站", "Site"], alert: ["告警", "Alert"], incident: ["故障", "Incident"],
  ssl: ["证书", "SSL"], security: ["安全", "Security"], auto_heal: ["自动修复", "Auto-heal"], backup: ["备份", "Backup"], system: ["系统", "System"],
};
const SEVERITY: Record<string, [string, string, string]> = {
  critical: ["严重", "Critical", "text-danger-500"], error: ["错误", "Error", "text-danger-500"], warning: ["警告", "Warning", "text-warn-500"],
  success: ["成功", "Success", "text-rust-400"], info: ["信息", "Info", "text-dark-200"],
};

export default function BtNotifications() {
  const t = useT();
  const nav = useNavigate();
  const { user } = useAuth();
  const [rows, setRows] = useState<Notif[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [more, setMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [category, setCategory] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [detail, setDetail] = useState<Notif | null>(null);

  // 推送的处理函数只装一次，当前的筛选条件放进 ref 让它读得到
  const filters = useRef({ unreadOnly, category });
  useEffect(() => { filters.current = { unreadOnly, category }; });
  const seq = useRef(0);

  const url = useCallback((before?: string) => {
    const p = new URLSearchParams({ limit: String(PAGE) });
    if (before) p.set("before", before);
    if (category) p.set("category", category);
    if (unreadOnly) p.set("unread", "true");
    return `/notifications?${p.toString()}`;
  }, [category, unreadOnly]);
  const loadSummary = useCallback(() => { api.get<Summary>("/notifications/summary").then(setSummary).catch(() => {}); }, []);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setRows(null);
    try {
      const d = await api.get<Notif[]>(url());
      if (mine !== seq.current) return;
      setRows(d);
      setMore(d.length >= PAGE);
      setLoadError("");
    } catch (err) {
      if (mine !== seq.current) return;
      setRows([]);
      setMore(false);
      setLoadError(errText(err));
    }
  }, [url]);
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  useEffect(loadSummary, [loadSummary]);

  useEffect(() => {
    const es = new EventSource("/api/notifications/stream");
    es.onmessage = (e) => {
      let n: Notif;
      try {
        n = JSON.parse(e.data) as Notif;
      } catch {
        return; // 保活文本
      }
      if (!n?.id) return;
      loadSummary(); // 不管符不符合当前筛选，总数和分类数都变了
      const f = filters.current;
      if ((f.category && n.category !== f.category) || (f.unreadOnly && n.read_at)) return;
      setRows((old) => (!old || old.some((x) => x.id === n.id) ? old : [n, ...old]));
    };
    return () => es.close();
  }, [loadSummary]);

  /** 未读数以服务器为准：本页和外壳各自重新取一次 */
  const changed = () => { loadSummary(); announce(); };
  const act = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || "");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      changed();
    }
  };
  /** 逐条执行。404 说明那条已经读过或删掉了，当作成功。 */
  const each = async (list: Notif[], call: (n: Notif) => Promise<unknown>, apply: (done: Set<string>) => void) => {
    const done = new Set<string>();
    let first = "";
    for (const n of list) {
      try {
        await call(n);
        done.add(n.id);
      } catch (err) {
        if (isGone(err)) done.add(n.id);
        else first ||= errText(err);
      }
    }
    apply(done);
    if (first) throw new Error(t(`${done.size} 条成功，${list.length - done.size} 条失败：${first}`, `${done.size} done, ${list.length - done.size} failed: ${first}`));
  };
  const markRead = (list: Notif[]) => {
    const todo = list.filter((n) => !n.read_at);
    if (todo.length === 0) return;
    void act(() => each(todo, (n) => api.post(`/notifications/${n.id}/read`), (done) => {
      const now = new Date().toISOString();
      setRows((old) => old && old.map((n) => (done.has(n.id) ? { ...n, read_at: n.read_at || now } : n)));
    }));
  };
  const askRemove = (list: Notif[]) => setAsk({
    title: t("删除通知", "Delete notifications"), ok: t("删除", "Delete"),
    text: list.length === 1
      ? t(`确定删除通知「${tr(list[0].title)}」吗？删除后不能恢复。只删你自己的这一条，别的账号收到的不受影响。`, `Delete "${list[0].title}"? This cannot be undone. Other accounts keep their own copy.`)
      : t(`确定删除选中的 ${list.length} 条通知吗？其中 ${list.filter((n) => !n.read_at).length} 条还没读。删除后不能恢复，别的账号收到的不受影响。`, `Delete ${list.length} notifications (${list.filter((n) => !n.read_at).length} unread)? This cannot be undone. Other accounts keep their own copies.`),
    run: () => act(async () => {
      await each(list, (n) => api.delete(`/notifications/${n.id}`), (done) => setRows((old) => old && old.filter((n) => !done.has(n.id))));
      return t(`已删除 ${list.length} 条通知`, `Deleted ${list.length} notification(s)`);
    }),
  });
  const readAll = () => act(async () => {
    await api.post("/notifications/read-all");
    const now = new Date().toISOString();
    setRows((old) => old && old.map((n) => ({ ...n, read_at: n.read_at || now })));
    if (unreadOnly) void load();
    return t("全部通知已标为已读", "All notifications marked as read");
  });
  const loadMore = async () => {
    const last = rows?.[rows.length - 1];
    if (!last) return;
    const mine = seq.current;
    setBusy(true);
    try {
      const d = await api.get<Notif[]>(url(last.created_at));
      if (mine !== seq.current) return; // 这期间换了筛选条件
      setRows((old) => {
        const have = new Set((old || []).map(rowKey));
        return [...(old || []), ...d.filter((n) => !have.has(n.id))];
      });
      setMore(d.length >= PAGE);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  const open = (n: Notif) => {
    markRead([n]);
    if (safeLink(n.link)) nav(n.link);
    else setDetail(n);
  };

  const catName = (c: string) => (CATEGORY[c] ? t(...CATEGORY[c]) : c);
  const severity = (s: string) => {
    const v = SEVERITY[s];
    return <span className={v?.[2] || "text-dark-200"}>● {v ? t(v[0], v[1]) : s}</span>;
  };
  const columns: BtColumn<Notif>[] = [
    { key: "read", title: t("状态", "Status"), sort: (n) => (n.read_at ? 1 : 0), render: (n) => (n.read_at ? <span className="text-dark-300">{t("已读", "Read")}</span> : <button type="button" className="bt-state off" title={t("点击标为已读", "Click to mark as read")} onClick={() => markRead([n])}>{t("未读", "Unread")}</button>) },
    { key: "severity", title: t("级别", "Severity"), sort: (n) => Object.keys(SEVERITY).indexOf(n.severity), render: (n) => severity(n.severity) },
    {
      key: "title", title: t("内容", "Message"),
      render: (n) => (
        <div className="py-1" style={{ whiteSpace: "normal", minWidth: 280, maxWidth: 680 }}>
          <button type="button" className={`bt-link text-left break-words${n.read_at ? "" : " font-semibold"}`} title={safeLink(n.link) ? t("前往相关页面", "Go to the related page") : t("查看详情", "View details")} onClick={() => open(n)}>{tr(n.title)}</button>
          <div className="text-xs text-dark-300 whitespace-pre-line break-words line-clamp-3">{tr(n.message)}</div>
        </div>
      ),
    },
    { key: "category", title: t("分类", "Category"), sort: (n) => n.category, render: (n) => catName(n.category) },
    { key: "time", title: t("时间", "Time"), sort: (n) => n.created_at, render: (n) => localTime(n.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (n) => <BtActions actions={[
        { label: t("详情", "Details"), onClick: () => { markRead([n]); setDetail(n); } },
        ...(n.read_at ? [] : [{ label: t("标为已读", "Mark read"), disabled: busy, onClick: () => markRead([n]) }]),
        { label: t("删除", "Delete"), danger: true, onClick: () => askRemove([n]) },
      ]} />,
    },
  ];

  const q = search.trim().toLowerCase();
  const shown = useMemo(() => (rows || []).filter((n) => !q || `${n.title}\n${n.message}\n${tr(n.title)}\n${tr(n.message)}`.toLowerCase().includes(q)), [rows, q]);
  const readCount = summary ? summary.total - summary.unread : 0;
  const cats = summary?.categories || [];

  return (
    <BtPage>
      <BtTabs
        tabs={[{ key: "all", label: t("全部通知", "All"), count: summary?.total }, { key: "unread", label: t("未读", "Unread"), count: summary?.unread }]}
        active={unreadOnly ? "unread" : "all"}
        onChange={(k) => setUnreadOnly(k === "unread")}
        right={
          <>
            {/* 通知渠道在面板设置里，只有管理员进得去，其他角色不给这个入口 */}
            {user?.role === "admin" && <Link className="bt-link" to="/settings?tab=channels">{t("设置通知渠道", "Alert channels")}</Link>}
            <Link className="bt-link" to="/notifications?view=orig">{t("原版页面", "Original page")}</Link>
          </>
        }
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("通知加载失败：", "Could not load notifications: ")}{loadError}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" disabled={busy || !summary?.unread} title={t("不管当前筛选，所有未读都会标为已读", "Applies to every unread notification, not just the filtered ones")} onClick={() => { void readAll(); }}>{t("全部标为已读", "Mark all read")}</BtBtn>
          <BtBtn disabled={busy || readCount <= 0} onClick={() => setAsk({
            title: t("清空已读通知", "Clear read notifications"), ok: t("清空", "Clear"),
            text: t(`确定删除全部 ${readCount} 条已读通知吗？不管当前筛选，所有分类的已读通知都会删掉，不能恢复。未读的保留。`, `Delete all ${readCount} read notifications, in every category regardless of the current filter? This cannot be undone. Unread ones are kept.`),
            run: () => act(async () => {
              const r = await api.delete<{ deleted: number }>("/notifications/read");
              void load();
              return t(`已清空 ${r.deleted} 条已读通知`, `Cleared ${r.deleted} read notification(s)`);
            }),
          })}>{t("清空已读", "Clear read")}{readCount > 0 ? `（${readCount}）` : ""}</BtBtn>
          <select className="bt-select" value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t("分类", "Category")}>
            <option value="">{t("全部分类", "All categories")}</option>
            {cats.map((c) => <option key={c.category} value={c.category}>{catName(c.category)}（{unreadOnly ? c.unread : c.total}）</option>)}
            {category && !cats.some((c) => c.category === category) && <option value={category}>{catName(category)}（0）</option>}
          </select>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入标题或内容", "Search notifications")} />
          <BtBtn onClick={() => { void load(); changed(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable
          rows={shown}
          columns={columns}
          rowKey={rowKey}
          loading={rows === null}
          empty={loadError ? t("加载失败，请点「刷新」重试", "Loading failed; press Refresh to retry") : q || category || unreadOnly ? t("没有符合条件的通知", "Nothing matches this filter") : t("还没有通知，告警和系统事件会出现在这里", "No notifications yet; alerts and system events appear here")}
          batch={[
            { key: "read", label: t("标为已读", "Mark read"), run: markRead },
            { key: "delete", label: t("删除通知", "Delete"), run: askRemove },
          ]}
        />
        {more && <div className="pt-3 text-center"><BtBtn disabled={busy} onClick={() => { void loadMore(); }}>{t(`已加载 ${rows?.length || 0} 条，加载更早的通知`, `${rows?.length || 0} loaded, load older`)}</BtBtn></div>}
        <ul className="bt-tips mt-3">
          <li>{t("新通知会实时出现在列表最上面，不用刷新。", "New notifications appear at the top by themselves.")}</li>
          <li>{t("通知默认保留 30 天，到期自动删除，没读的也会删。", "Notifications are kept for 30 days by default, then removed even if unread.")}</li>
          {more && <li>{t("搜索只在已经加载出来的通知里找。", "Search covers only the notifications loaded so far.")}</li>}
        </ul>
      </BtCard>

      {detail && (
        <BtDialog title={t("通知详情", "Notification")} width={620} onClose={() => setDetail(null)}
          footer={<>
            <BtBtn onClick={() => setDetail(null)}>{t("关闭", "Close")}</BtBtn>
            {safeLink(detail.link) && <Link className="bt-btn bt-btn-primary" to={detail.link}>{t("前往相关页面", "Go to the related page")}</Link>}
          </>}>
          <div className="text-base font-semibold break-words mb-2">{tr(detail.title)}</div>
          <div className="flex flex-wrap gap-4 text-xs text-dark-300 mb-4">{severity(detail.severity)}<span>{catName(detail.category)}</span><span>{localTime(detail.created_at)}</span></div>
          <div className="whitespace-pre-line break-words leading-6">{tr(detail.message)}</div>
        </BtDialog>
      )}
      {ask && (
        <BtConfirm title={ask.title} danger busy={busy} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await ask.run(); setAsk(null); }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
