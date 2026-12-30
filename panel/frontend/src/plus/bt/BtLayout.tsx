import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, NavLink, Outlet, useLocation } from "react-router-dom";
import CommandPalette from "../../components/CommandPalette";
import { useBranding } from "../../context/BrandingContext";
import { useServer } from "../../context/ServerContext";
import { Icon } from "../../data/icons";
import { isMenuHidden } from "../../data/menuOptions";
import type { NavItem } from "../../data/navItems";
import { badgeCount, useLayoutState } from "../../hooks/useLayoutState";
import { api } from "../../api";
import type { PlusUpdate } from "../UpdateNote";
import { getLang, LANG_EVENT, type Lang } from "../i18n";
import { btFeatured, btMain, type BtEntry } from "./menu";
import { setUiMode } from "./mode";

const BtReseller = lazy(() => import("./pages/BtReseller"));

// 这些路径在宝塔风格下换成宝塔式的页面；地址带 ?view=orig 时照旧显示原版页面。
const BT_PAGES: Record<string, ReturnType<typeof lazy>> = {
  "/": lazy(() => import("./pages/BtHome")),
  "/sites": lazy(() => import("./pages/BtSites")),
  "/databases": lazy(() => import("./pages/BtDatabases")),
  "/apps": lazy(() => import("./pages/BtDocker")),
  "/security": lazy(() => import("./pages/BtSecurity")),
  "/monitoring": lazy(() => import("./pages/BtMonitor")),
  "/logs": lazy(() => import("./pages/BtLogs")),
  "/backup-orchestrator": lazy(() => import("./pages/BtBackup")),
  "/settings": lazy(() => import("./pages/BtSettings")),
  "/plus/files": lazy(() => import("./pages/BtFiles")),
  "/servers": lazy(() => import("./pages/BtServers")),
  "/terminal": lazy(() => import("./pages/BtTerminal")),
  "/sites/:id": lazy(() => import("./pages/BtSiteDetail")),
  "/sites/:id/backups": lazy(() => import("./pages/BtSiteBackups")),
  "/sites/:id/crons": lazy(() => import("./pages/BtSiteCrons")),
  "/sites/:id/deploy": lazy(() => import("./pages/BtSiteDeploy")),
  "/sites/:id/wordpress": lazy(() => import("./pages/BtSiteWordPress")),
  "/wordpress-toolkit": lazy(() => import("./pages/BtWpToolkit")),
  "/dns": lazy(() => import("./pages/BtDns")),
  "/cdn": lazy(() => import("./pages/BtCdn")),
  "/notifications": lazy(() => import("./pages/BtNotifications")),
  "/mail": lazy(() => import("./pages/BtMail")),
  "/git-deploys": lazy(() => import("./pages/BtGitDeploys")),
  "/users": lazy(() => import("./pages/BtUsers")),
  "/resellers": lazy(() => import("./pages/BtResellers")),
  "/reseller": BtReseller,
  "/reseller/users": BtReseller,
  "/container-policies": lazy(() => import("./pages/BtContainerPolicies")),
  "/secrets": lazy(() => import("./pages/BtSecrets")),
  "/account": lazy(() => import("./pages/BtAccount")),
  "/integrations": lazy(() => import("./pages/BtIntegrations")),
  "/system": lazy(() => import("./pages/BtSystem")),
  "/telemetry": lazy(() => import("./pages/BtTelemetry")),
  "/migration": lazy(() => import("./pages/BtMigration")),
};

// 宝塔式页面自己认得的 ?tab=。别处的链接带着其他页签名（例如 /security?tab=diagnostics、
// /monitoring?tab=statuspage）时，那个页签只有原版有，直接显示原版页面。
const BT_TABS: Record<string, string[]> = {
  "/monitoring": ["resource", "monitors", "alerts"],
  "/logs": ["audit", "system"],
  "/integrations": ["webhooks", "extensions", "whmcs", "migrations"],
  "/system": ["updates", "health", "gpu"],
  "/telemetry": ["updates", "snapshots", "fleet", "drift", "events", "config"],
};

/** 地址对应 BT_PAGES 的哪一项。站点的文件页带站点 id，和「文件」菜单是同一个页面。 */
function pageKey(pathname: string): string {
  const path = pathname.replace(/(.)\/+$/, "$1");
  if (/^\/sites\/[^/]+\/files$/.test(path)) return "/plus/files";
  return path.replace(/^\/sites\/[^/]+/, "/sites/:id");
}

const COLLAPSE_KEY = "dpplus-bt-collapsed";
const MORE_KEY = "dpplus-bt-more";

function stored(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
function store(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // 存不了就只在本次会话里生效
  }
}

function useLang(): Lang {
  const [lang, set] = useState<Lang>(getLang);
  useEffect(() => {
    const sync = () => set(getLang());
    window.addEventListener(LANG_EVENT, sync);
    return () => window.removeEventListener(LANG_EVENT, sync);
  }, []);
  return lang;
}

/** 多于一个节点时才出现的节点切换。 */
/** 有新版本时顶栏提醒管理员；进面板时查一次，查的是后端存着的结果，不联网 */
function UpdateChip({ zh, admin }: { zh: boolean; admin: boolean }) {
  const [latest, setLatest] = useState("");
  useEffect(() => {
    if (!admin) return;
    let on = true;
    api.get<PlusUpdate>("/plus/update").then((d) => { if (on && d.can && d.fresh) setLatest(d.latest); }).catch(() => {});
    return () => { on = false; };
  }, [admin]);
  if (!latest) return null;
  return <Link to="/telemetry" className="bt-chip font-semibold" title={zh ? `有新版本 v${latest}` : `v${latest} is available`}><span className="w-2 h-2 rounded-full bg-warn-500" />{zh ? "有新版本" : "Update"}</Link>;
}

function NodePicker({ zh }: { zh: boolean }) {
  const { servers, activeServer, setActiveServerId } = useServer();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  if (servers.length <= 1) return null;
  const dot = (status?: string) =>
    status === "online" ? "bg-rust-500" : status === "offline" ? "bg-danger-500" : "bg-dark-500";
  return (
    <div className="relative" ref={ref}>
      <button type="button" className="bt-chip" onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open}>
        <span className={`w-2 h-2 rounded-full ${dot(activeServer?.status)}`} />
        <span className="max-w-40 truncate">{activeServer?.name || (zh ? "选择节点" : "Select node")}</span>
        <Icon name="chevronDown" className="w-3.5 h-3.5" />
      </button>
      {open && (
        <div role="listbox" className="absolute left-0 top-full mt-1 z-50 min-w-52 bg-dark-950 border border-dark-700 rounded-lg shadow-xl overflow-hidden">
          {servers.map((s) => (
            <button
              key={s.id}
              type="button"
              role="option"
              aria-selected={s.id === activeServer?.id}
              onClick={() => {
                setActiveServerId(s.id);
                setOpen(false);
                window.location.href = "/";
              }}
              className={`w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-dark-800 ${s.id === activeServer?.id ? "text-rust-400 font-medium" : "text-dark-200"}`}
            >
              <span className={`w-2 h-2 rounded-full shrink-0 ${dot(s.status)}`} />
              <span className="flex-1 truncate">{s.name}</span>
              {s.is_local && <span className="text-[11px] text-dark-400">{zh ? "本机" : "local"}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function BtLayout() {
  const state = useLayoutState();
  const branding = useBranding();
  const { activeServer } = useServer();
  const location = useLocation();
  const lang = useLang();
  const zh = lang === "zh-CN";
  const [collapsed, setCollapsed] = useState(() => stored(COLLAPSE_KEY));
  const [moreOpen, setMoreOpen] = useState(() => stored(MORE_KEY));
  const hide = (key: string) => isMenuHidden(key, state.hiddenMenu);

  // 当前账号看得到的页面，按路径索引；菜单只从这里取，角色规则不在这里重写一遍。
  const { main, featured, more } = useMemo(() => {
    const visible = new Map<string, NavItem>();
    for (const g of state.visibleGroups) for (const item of g.items) visible.set(item.to, item);
    // 原版没有单独的「文件」菜单（文件管理挂在每个站点下面）：看得到网站的账号就看得到它
    if (visible.has("/sites")) visible.set("/plus/files", { to: "/plus/files", label: "Files", iconName: "files" });
    const take = (list: BtEntry[]) =>
      list.filter((e) => visible.has(e.to)).map((e) => ({ ...e, icon: visible.get(e.to)!.iconName }));
    const used = new Set([...btMain, ...btFeatured].map((e) => e.to));
    return {
      main: take(btMain),
      featured: take(btFeatured),
      more: [...visible.values()].filter((item) => !used.has(item.to)),
    };
  }, [state.visibleGroups]);

  // 正在看的页面在「更多」里时，把它展开，否则菜单里找不到当前位置
  const inMore = more.some((item) => item.to !== "/" && location.pathname.startsWith(item.to));
  const showMore = moreOpen || inMore;

  // 当前页的菜单项在可视范围之外时（菜单比屏幕长），把它滚进来
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    navRef.current?.querySelector(".bt-nav-item.active")?.scrollIntoView({ block: "nearest" });
  }, [location.pathname, showMore, state.loading]);

  // 手机上点了菜单项后收起抽屉
  const { setSidebarOpen } = state;
  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname, setSidebarOpen]);

  if (state.loading) {
    return (
      <div className="flex items-center justify-center h-screen bg-dark-900">
        <div className="w-8 h-8 border-4 border-rust-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }
  if (!state.user.email) return <Navigate to="/login" replace />;

  const query = new URLSearchParams(location.search);
  const here = pageKey(location.pathname);
  const askedTab = query.get("tab");
  const isOrigView = !!BT_PAGES[here] && (query.get("view") === "orig" || (askedTab !== null && !(BT_TABS[here] || []).includes(askedTab)));
  const BtPageFor = isOrigView ? null : BT_PAGES[here] || null;

  const title = branding.hideBranding ? "" : activeServer?.name || branding.panelName;
  const narrow = collapsed && !state.sidebarOpen;
  const item = (to: string, icon: string, label: string, own: boolean) => (
    <NavLink
      key={to}
      to={to}
      end={to === "/"}
      title={narrow ? label : undefined}
      className={({ isActive }) => `bt-nav-item${(here === "/plus/files" ? to === here : isActive) ? " active" : ""}`}
    >
      <Icon name={icon} className="w-5 h-5 shrink-0" />
      {/* 自己按语言给出叫法的项不交给页面翻译层；原版的英文标签则让它翻 */}
      <span className="bt-nav-label" {...(own ? { "data-no-i18n": "" } : {})}>{label}</span>
    </NavLink>
  );

  return (
    <div className="flex h-screen bg-dark-900">
      <CommandPalette />
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:z-[100] focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:bg-rust-500 focus:text-white focus:rounded-lg">
        {zh ? "跳到正文" : "Skip to main content"}
      </a>

      {state.sidebarOpen && (
        <div className="fixed inset-0 bg-black/50 z-40 md:hidden" role="presentation" onClick={() => state.setSidebarOpen(false)} />
      )}

      <aside
        className={`bt-side ${narrow ? "bt-side-collapsed w-16" : "w-[204px]"} fixed md:static inset-y-0 left-0 z-50 flex flex-col shrink-0 transition-transform md:translate-x-0 ${state.sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}
        aria-label={zh ? "主菜单" : "Main menu"}
      >
        <div className="bt-side-head flex items-center gap-2 h-14 px-4 shrink-0">
          {branding.logoUrl ? (
            <img src={branding.logoUrl} alt="" className="w-6 h-6 rounded shrink-0" />
          ) : (
            <span className="w-6 h-6 rounded bg-rust-500 text-white text-xs font-bold flex items-center justify-center shrink-0" aria-hidden="true">
              {(title || "P").charAt(0).toUpperCase()}
            </span>
          )}
          {!narrow && <span className="flex-1 min-w-0 truncate text-[15px] font-semibold" data-no-i18n>{title}</span>}
          {!narrow && !hide("chrome:notifications") && (
            <Link
              to="/notifications"
              title={zh ? `${state.notifCount} 条未读通知` : `${state.notifCount} unread notifications`}
              className={`px-2 min-w-7 text-center rounded-md text-xs font-bold leading-6 text-white ${state.notifCount > 0 ? "bg-danger-500" : "bg-rust-500"}`}
              data-no-i18n
            >
              {badgeCount(state.notifCount)}
            </Link>
          )}
        </div>

        <nav ref={navRef} className="flex-1 overflow-y-auto pb-3">
          {main.map((e) => item(e.to, e.icon, zh ? e.zh : e.en, true))}
          {featured.length > 0 && <div className="bt-nav-title" data-no-i18n>{zh ? "特色功能" : "Plus"}</div>}
          {featured.map((e) => item(e.to, e.icon, zh ? e.zh : e.en, true))}
          {more.length > 0 && (
            <button
              type="button"
              className="bt-nav-item w-[calc(100%-20px)] text-left"
              style={narrow ? { width: "calc(100% - 16px)" } : undefined}
              aria-expanded={showMore}
              title={narrow ? (zh ? "更多" : "More") : undefined}
              onClick={() => {
                store(MORE_KEY, !showMore);
                setMoreOpen(!showMore);
              }}
            >
              <Icon name="extensions" className="w-5 h-5 shrink-0" />
              <span className="bt-nav-label flex-1" data-no-i18n>{zh ? "更多" : "More"}</span>
              {!narrow && <Icon name="chevronDown" className={`w-4 h-4 transition-transform ${showMore ? "rotate-180" : ""}`} />}
            </button>
          )}
          {showMore && more.map((m) => item(m.to, m.iconName, m.label, false))}
          <button
            type="button"
            className="bt-nav-item w-[calc(100%-20px)] text-left"
            style={narrow ? { width: "calc(100% - 16px)" } : undefined}
            title={narrow ? (zh ? "退出" : "Log out") : undefined}
            onClick={state.logout}
          >
            <Icon name="logout" className="w-5 h-5 shrink-0" />
            <span className="bt-nav-label" data-no-i18n>{zh ? "退出" : "Log out"}</span>
          </button>
        </nav>

        <div className="hidden md:flex items-center h-11 px-4 shrink-0 border-t border-white/10">
          <button
            type="button"
            className="p-1.5 rounded hover:bg-white/10"
            aria-label={collapsed ? (zh ? "展开菜单" : "Expand menu") : (zh ? "收起菜单" : "Collapse menu")}
            title={collapsed ? (zh ? "展开菜单" : "Expand menu") : (zh ? "收起菜单" : "Collapse menu")}
            onClick={() => {
              store(COLLAPSE_KEY, !collapsed);
              setCollapsed(!collapsed);
            }}
          >
            <svg className={`w-4 h-4 ${collapsed ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M10 12h10M4 18h16M7 9.5L4 12l3 2.5" />
            </svg>
          </button>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col h-screen overflow-hidden">
        <header className="bt-top flex items-center gap-3 mx-3 mt-3 px-4 h-14 shrink-0" data-no-i18n>
          <button type="button" className="p-2 -ml-2 md:hidden rounded-lg text-dark-300 hover:bg-dark-800" onClick={() => state.setSidebarOpen(true)} aria-label={zh ? "打开菜单" : "Open menu"}>
            <Icon name="hamburger" className="w-5 h-5" />
          </button>
          <span className="w-8 h-8 rounded-full bg-rust-100 text-rust-400 text-sm font-bold flex items-center justify-center shrink-0" aria-hidden="true">
            {state.user.email.charAt(0).toUpperCase()}
          </span>
          <Link to="/account" className="hidden sm:block min-w-0 leading-tight hover:text-rust-400" title={zh ? "我的账号" : "My account"}>
            <span className="block text-sm font-medium text-dark-100 truncate max-w-48">{state.user.email}</span>
            <span className="block text-xs text-dark-400">{state.user.role}</span>
          </Link>
          <NodePicker zh={zh} />
          {state.canSeeHealth && !hide("chrome:health") && (
            <span className="hidden lg:inline-flex items-center gap-1.5 text-xs text-dark-400">
              <span className={`w-2 h-2 rounded-full ${state.apiHealthy === null ? "bg-dark-500" : state.apiHealthy ? "bg-rust-500" : "bg-danger-500"}`} />
              {state.apiHealthy === null ? (zh ? "检查中" : "Checking") : state.apiHealthy ? (zh ? "运行正常" : "Healthy") : (zh ? "连接异常" : "Disconnected")}
            </span>
          )}
          <span className="flex-1" />
          <UpdateChip zh={zh} admin={state.user.role === "admin"} />
          {state.firingCount > 0 && (
            <Link to="/monitoring?tab=alerts" className="bt-chip !bg-danger-500/10 !text-danger-500 font-semibold">
              {zh ? `${badgeCount(state.firingCount)} 条告警` : `${badgeCount(state.firingCount)} firing`}
            </Link>
          )}
          {!hide("chrome:search") && (
            <button type="button" className="bt-chip" onClick={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))}>
              <Icon name="search" className="w-4 h-4" />
              <span className="hidden sm:inline">{zh ? "搜索" : "Search"}</span>
              <kbd className="hidden lg:inline text-[11px] text-dark-400">Ctrl K</kbd>
            </button>
          )}
          <button type="button" className="bt-chip" onClick={() => setUiMode("orig")} title={zh ? "切换为原版界面（随时可以切回来）" : "Switch to the original interface"}>
            {zh ? "原版界面" : "Original UI"}
          </button>
        </header>

        {state.twoFaEnforced && !state.twoFaEnabled && (
          <div className="mx-3 mt-3 px-4 py-3 rounded-lg border bg-warn-500/5 border-warn-500/20 flex items-center justify-between gap-3">
            <span className="text-sm text-warn-400 font-medium">Two-factor authentication is required. Enable it from My Account.</span>
            <Link to="/account" className="px-3 py-1.5 bg-warn-500 text-white rounded text-xs font-bold shrink-0">Set Up 2FA</Link>
          </div>
        )}

        <main id="main-content" className="flex-1 overflow-y-auto">
          {BtPageFor ? (
            <Suspense fallback={<div className="p-10 text-center text-dark-400">…</div>}>
              <BtPageFor />
            </Suspense>
          ) : (
            <>
              {isOrigView && (
                <div className="mx-3 mt-3 px-4 py-2 rounded-lg bg-dark-950 text-sm text-dark-300 flex items-center gap-3" data-no-i18n>
                  <span>{zh ? "这是原版页面。" : "This is the original page."}</span>
                  <Link className="bt-link" to={location.pathname}>{zh ? "返回宝塔式页面" : "Back to the BaoTa-style page"}</Link>
                </div>
              )}
              <Outlet />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
