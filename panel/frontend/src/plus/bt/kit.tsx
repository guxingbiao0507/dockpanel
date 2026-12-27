// 宝塔式页面的通用零件：页签、卡片、工具栏按钮、带勾选的表格、行内文字操作、
// 底部的批量操作和分页、弹窗、圆环仪表。样式在 bt.css 的「页面零件」一节。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { getLang, LANG_EVENT, t as translate, type Lang } from "../i18n";

export function useLang(): Lang {
  const [lang, set] = useState<Lang>(getLang);
  useEffect(() => {
    const sync = () => set(getLang());
    window.addEventListener(LANG_EVENT, sync);
    return () => window.removeEventListener(LANG_EVENT, sync);
  }, []);
  return lang;
}

/** 按当前语言取词：`const t = useT(); t("网站", "Websites")` */
export function useT(): (zh: string, en: string) => string {
  const zh = useLang() === "zh-CN";
  return (a, b) => (zh ? a : b);
}

/** 后端的报错多数是英文，词典里有的换成中文（宝塔式页面不走自动翻译）。 */
export function errText(e: unknown): string {
  return translate(e instanceof Error ? e.message : String(e));
}

/** 后端给的是 UTC 时间，换成浏览器所在时区的「年-月-日 时:分:秒」。认不出的原样返回。
 *  没写时区的字符串，只有在 `utc` 为真时才当成 UTC。 */
export function localTime(value: string | null | undefined, utc = false): string {
  if (!value) return "-";
  let iso = value.replace(" ", "T");
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(iso);
  if (!zoned) {
    if (!utc) return value.replace("T", " ").slice(0, 19);
    iso += "Z";
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ── 页面骨架 ─────────────────────────────────────────── */

export function BtPage({ children }: { children: ReactNode }) {
  return <div className="bt-page" data-no-i18n>{children}</div>;
}

export interface BtTab {
  key: string;
  label: string;
  count?: number;
}

export function BtTabs({ tabs, active, onChange, right }: { tabs: BtTab[]; active: string; onChange: (key: string) => void; right?: ReactNode }) {
  return (
    <div className="bt-card bt-tabs" role="tablist">
      {tabs.map((tab) => (
        <button key={tab.key} type="button" role="tab" aria-selected={tab.key === active} className={`bt-tab${tab.key === active ? " active" : ""}`} onClick={() => onChange(tab.key)}>
          {tab.label}
          {tab.count !== undefined && <span className="bt-tab-count">{tab.count}</span>}
        </button>
      ))}
      {right && <div className="ml-auto flex items-center gap-2 pr-3">{right}</div>}
    </div>
  );
}

export function BtCard({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`bt-card bt-card-body ${className}`}>{children}</div>;
}

export function BtToolbar({ children }: { children: ReactNode }) {
  return <div className="bt-toolbar">{children}</div>;
}

export function BtBtn({
  children,
  onClick,
  kind = "default",
  disabled,
  type = "button",
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "default" | "danger";
  disabled?: boolean;
  type?: "button" | "submit";
  title?: string;
}) {
  return (
    <button type={type} className={`bt-btn bt-btn-${kind}`} onClick={onClick} disabled={disabled} title={title}>
      {children}
    </button>
  );
}

export function BtSearch({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="bt-search">
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
      <span className="bt-search-icon" aria-hidden="true">
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="11" cy="11" r="7" /><path strokeLinecap="round" d="M20 20l-3.5-3.5" /></svg>
      </span>
    </div>
  );
}

export function BtNotice({ kind, children, onClose }: { kind: "error" | "ok" | "info"; children: ReactNode; onClose?: () => void }) {
  return (
    <div className={`bt-notice bt-notice-${kind}`} role={kind === "error" ? "alert" : "status"}>
      <div className="flex-1 min-w-0">{children}</div>
      {onClose && <button type="button" className="bt-link shrink-0" onClick={onClose}>×</button>}
    </div>
  );
}

/* ── 行内的文字操作：统计 | 设置 | 删除 ─────────────────── */

export interface BtAction {
  label: string;
  onClick?: () => void;
  /** 站内页面的路径 */
  to?: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

export function BtActions({ actions }: { actions: BtAction[] }) {
  return (
    <span className="bt-actions">
      {actions.map((a, i) => (
        <span key={a.label} className="inline-flex items-center">
          {i > 0 && <span className="bt-actions-sep" aria-hidden="true">|</span>}
          {a.to ? (
            <Link className={`bt-link${a.danger ? " bt-link-danger" : ""}`} to={a.to} title={a.title}>{a.label}</Link>
          ) : (
            <button type="button" className={`bt-link${a.danger ? " bt-link-danger" : ""}`} onClick={a.onClick} disabled={a.disabled} title={a.title}>{a.label}</button>
          )}
        </span>
      ))}
    </span>
  );
}

/* ── 表格：勾选、排序、底部批量操作和分页 ─────────────────── */

export interface BtColumn<T> {
  key: string;
  title: string;
  render: (row: T) => ReactNode;
  /** 给出排序依据就可以点表头排序 */
  sort?: (row: T) => string | number;
  align?: "left" | "right";
  width?: string;
}

export interface BtBatchOp<T> {
  key: string;
  label: string;
  run: (rows: T[]) => void;
}

export function BtTable<T>({
  rows,
  columns,
  rowKey,
  loading,
  empty,
  batch,
  pageSizes = [10, 20, 50, 100],
}: {
  rows: T[];
  columns: BtColumn<T>[];
  rowKey: (row: T) => string;
  loading?: boolean;
  empty?: string;
  batch?: BtBatchOp<T>[];
  pageSizes?: number[];
}) {
  const t = useT();
  const [sortKey, setSortKey] = useState("");
  const [asc, setAsc] = useState(true);
  const [size, setSize] = useState(pageSizes[0]);
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [op, setOp] = useState("");
  const [jump, setJump] = useState("1");

  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sortKey);
    if (!col?.sort) return rows;
    const by = col.sort;
    return [...rows].sort((a, b) => {
      const x = by(a);
      const y = by(b);
      const r = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return asc ? r : -r;
    });
  }, [rows, columns, sortKey, asc]);

  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const current = Math.min(page, pages);
  const shown = sorted.slice((current - 1) * size, current * size);

  // 行变了（搜索、刷新、删除）以后，丢掉已经不在列表里的勾选
  useEffect(() => {
    setPicked((old) => {
      const alive = new Set(rows.map(rowKey));
      const next = new Set([...old].filter((k) => alive.has(k)));
      return next.size === old.size ? old : next;
    });
  }, [rows, rowKey]);
  useEffect(() => setJump(String(current)), [current]);

  const allOn = shown.length > 0 && shown.every((r) => picked.has(rowKey(r)));
  const toggleAll = () => {
    const next = new Set(picked);
    for (const r of shown) {
      if (allOn) next.delete(rowKey(r));
      else next.add(rowKey(r));
    }
    setPicked(next);
  };
  const toggle = (k: string) => {
    const next = new Set(picked);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setPicked(next);
  };
  const chosen = rows.filter((r) => picked.has(rowKey(r)));
  const selectable = !!batch?.length;

  return (
    <div>
      <div className="bt-table-wrap">
        <table className="bt-table">
          <thead>
            <tr>
              {selectable && (
                <th style={{ width: 44 }}>
                  <input type="checkbox" checked={allOn} onChange={toggleAll} aria-label={t("全选本页", "Select page")} />
                </th>
              )}
              {columns.map((c) => (
                <th key={c.key} className={c.key === "ops" ? "bt-sticky" : undefined} style={{ width: c.width, textAlign: c.align || "left" }} aria-sort={sortKey === c.key ? (asc ? "ascending" : "descending") : undefined}>
                  {c.sort ? (
                    <button
                      type="button"
                      className="bt-th-sort"
                      onClick={() => {
                        if (sortKey === c.key) setAsc(!asc);
                        else {
                          setSortKey(c.key);
                          setAsc(true);
                        }
                      }}
                    >
                      {c.title}
                      <span className="bt-sort-mark" aria-hidden="true">{sortKey === c.key ? (asc ? "▲" : "▼") : "↕"}</span>
                    </button>
                  ) : (
                    c.title
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const k = rowKey(r);
              return (
                <tr key={k} className={picked.has(k) ? "picked" : undefined}>
                  {selectable && (
                    <td>
                      <input type="checkbox" checked={picked.has(k)} onChange={() => toggle(k)} aria-label={t("选择这一行", "Select row")} />
                    </td>
                  )}
                  {columns.map((c) => (
                    <td key={c.key} className={c.key === "ops" ? "bt-sticky" : undefined} style={{ textAlign: c.align || "left" }}>{c.render(r)}</td>
                  ))}
                </tr>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td colSpan={columns.length + (selectable ? 1 : 0)}>
                  <div className="bt-empty">{loading ? t("加载中…", "Loading…") : empty || t("暂无数据", "No data")}</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="bt-table-foot">
        {selectable && (
          <div className="flex items-center gap-2">
            <input type="checkbox" checked={allOn} onChange={toggleAll} aria-label={t("全选本页", "Select page")} />
            <select className="bt-select" value={op} onChange={(e) => setOp(e.target.value)} aria-label={t("批量操作", "Batch action")}>
              <option value="">{t("请选择批量操作", "Choose a batch action")}</option>
              {batch!.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
            </select>
            <BtBtn
              kind="primary"
              disabled={!op || chosen.length === 0}
              onClick={() => batch!.find((b) => b.key === op)?.run(chosen)}
              title={chosen.length === 0 ? t("先勾选要操作的行", "Select rows first") : undefined}
            >
              {t("批量操作", "Apply")}{chosen.length > 0 ? `（${chosen.length}）` : ""}
            </BtBtn>
          </div>
        )}
        <div className="bt-pager">
          <button type="button" className="bt-page-btn" disabled={current <= 1} onClick={() => setPage(current - 1)} aria-label={t("上一页", "Previous page")}>‹</button>
          <span className="bt-page-btn current" aria-current="page">{current}</span>
          <button type="button" className="bt-page-btn" disabled={current >= pages} onClick={() => setPage(current + 1)} aria-label={t("下一页", "Next page")}>›</button>
          <select
            className="bt-select"
            value={size}
            onChange={(e) => {
              setSize(Number(e.target.value));
              setPage(1);
            }}
            aria-label={t("每页条数", "Rows per page")}
          >
            {pageSizes.map((n) => <option key={n} value={n}>{t(`${n}条/页`, `${n} / page`)}</option>)}
          </select>
          <span className="text-dark-300">{t(`共 ${sorted.length} 条`, `${sorted.length} total`)}</span>
          <span className="text-dark-300">{t("前往", "Go to")}</span>
          <input
            className="bt-jump"
            value={jump}
            onChange={(e) => setJump(e.target.value.replace(/\D/g, ""))}
            onKeyDown={(e) => {
              if (e.key === "Enter") setPage(Math.min(pages, Math.max(1, Number(jump) || 1)));
            }}
            aria-label={t("页码", "Page number")}
          />
          <span className="text-dark-300">{t("页", "")}</span>
        </div>
      </div>
    </div>
  );
}

/* ── 弹窗 ─────────────────────────────────────────── */

export function BtDialog({
  title,
  onClose,
  children,
  footer,
  width = 720,
  live,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** 里面有原版的英文组件（进度框）时打开：挂到 body 下面，让翻译层能处理到。 */
  live?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // onClose 几乎每次渲染都是新函数：放进 ref，下面的 effect 才只在打开和关闭时各跑一次。
  // 否则每敲一个字都会重跑，焦点被抢回弹窗，输入框打不了第二个字。
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const el = box.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 弹窗叠着弹窗时，Esc 只关最上面那个
      const all = document.querySelectorAll(".bt-dialog");
      if (all[all.length - 1] === el) close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, [before]);
  const node = (
    <div className="bt-mask" {...(live ? {} : { "data-no-i18n": "" })}>
      <div ref={box} className="bt-dialog" style={{ maxWidth: width }} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <div className="bt-dialog-head">
          <span className="truncate">{title}</span>
          <button type="button" className="bt-dialog-x" onClick={onClose} aria-label="×">×</button>
        </div>
        <div className="bt-dialog-body">{children}</div>
        {footer && <div className="bt-dialog-foot">{footer}</div>}
      </div>
    </div>
  );
  return live ? createPortal(node, document.body) : node;
}

/** 弹窗里的一行表单：左边是右对齐的标签。用 div 而不是 label：行里常有按钮，
 *  label 会把点标签文字变成点按钮。 */
export function BtRow({ label, required, hint, children }: { label: string; required?: boolean; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="bt-row" role="group" aria-label={label || undefined}>
      <span className="bt-row-label">{required && <span className="text-danger-500 mr-1">*</span>}{label}</span>
      <span className="bt-row-field">
        {children}
        {hint && <span className="bt-row-hint">{hint}</span>}
      </span>
    </div>
  );
}

export function BtConfirm({ title, children, danger, busy, onOk, onCancel, okText }: { title: string; children: ReactNode; danger?: boolean; busy?: boolean; onOk: () => void; onCancel: () => void; okText?: string }) {
  const t = useT();
  return (
    <BtDialog
      title={title}
      onClose={onCancel}
      width={480}
      footer={
        <>
          <BtBtn onClick={onCancel}>{t("取消", "Cancel")}</BtBtn>
          <BtBtn kind={danger ? "danger" : "primary"} onClick={onOk} disabled={busy}>{busy ? t("处理中…", "Working…") : okText || t("确定", "OK")}</BtBtn>
        </>
      }
    >
      <div className="text-sm leading-6 text-dark-100">{children}</div>
    </BtDialog>
  );
}

/* ── 状态和仪表 ─────────────────────────────────────── */

export function BtState({ on, onText, offText, onClick, title }: { on: boolean; onText: string; offText: string; onClick?: () => void; title?: string }) {
  const body = (
    <>
      {on ? onText : offText}
      <span aria-hidden="true">{on ? " ▶" : " ❚❚"}</span>
    </>
  );
  const cls = `bt-state ${on ? "on" : "off"}`;
  return onClick ? <button type="button" className={cls} onClick={onClick} title={title}>{body}</button> : <span className={cls}>{body}</span>;
}

/** 圆环仪表。pct 为 0–100；高于 80 变橙，高于 90 变红。 */
export function BtGauge({ pct, label, detail }: { pct: number; label: string; detail: string }) {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const r = 44;
  const c = 2 * Math.PI * r;
  const color = p >= 90 ? "#c62828" : p >= 80 ? "#c2710c" : "#1f9d3d";
  return (
    <div className="bt-gauge">
      <svg viewBox="0 0 110 110" className="bt-gauge-ring" role="img" aria-label={`${label} ${Math.round(p)}%`}>
        <circle cx="55" cy="55" r={r} fill="none" stroke="#eceef1" strokeWidth="9" />
        <circle cx="55" cy="55" r={r} fill="none" stroke={color} strokeWidth="9" strokeLinecap="round" strokeDasharray={`${(p / 100) * c} ${c}`} transform="rotate(-90 55 55)" />
        <text x="55" y="62" textAnchor="middle" fontSize="24" fontWeight="700" fill={color}>{Math.round(p)}<tspan fontSize="11">%</tspan></text>
      </svg>
      <div className="min-w-0">
        <div className="text-sm text-dark-300">{label}</div>
        <div className="text-lg font-semibold text-dark-50 truncate">{detail}</div>
      </div>
    </div>
  );
}
