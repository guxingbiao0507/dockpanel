import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { BtDialog, BtRow } from "./bt/kit";

/** 宝塔风格下，这些零件换成宝塔式的样子：标题条 + 一张白卡片（顶上是工具栏）、
 *  编辑表单变成弹窗、说明列在卡片底部。页面本身不用分两套写。 */
const isBt = () => document.documentElement.getAttribute("data-ui") === "bt";
const InDialog = createContext(false);

export const inputCls =
  "w-full px-3 py-2 bg-dark-900 border border-dark-600 rounded-lg text-dark-50 text-sm focus:border-rust-500 focus:outline-none";
export const monoCls = inputCls + " font-mono leading-5";

export function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

export function Page({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  if (isBt()) {
    return (
      <div className="bt-page bt-plus">
        <div className="bt-card bt-tabs"><h1 className="bt-tab active">{title}</h1></div>
        <div className="bt-card bt-card-body space-y-4">
          {actions && <div className="bt-toolbar">{actions}</div>}
          {children}
          {subtitle && <ul className="bt-tips"><li>{subtitle}</li></ul>}
        </div>
      </div>
    );
  }
  return (
    <div className="p-6 space-y-6">
      <div className="page-header flex items-start justify-between gap-4">
        <div>
          <h1 className="page-header-title">{title}</h1>
          {subtitle && <p className="page-header-subtitle">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 max-w-full">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, hint, actions, children, dialog }: {
  title?: string; hint?: string; actions?: ReactNode; children: ReactNode;
  /** 给了关闭函数：宝塔风格下这张卡片以弹窗出现（添加、编辑、看日志这类） */
  dialog?: () => void;
}) {
  if (isBt() && dialog) {
    return (
      <BtDialog title={title || ""} onClose={dialog} footer={actions} width={780}>
        <InDialog.Provider value={true}>
          <div className="bt-form bt-plus space-y-4">
            {hint && <p className="text-dark-300 leading-6">{hint}</p>}
            {children}
          </div>
        </InDialog.Provider>
      </BtDialog>
    );
  }
  if (isBt()) {
    return (
      <section className="bt-section space-y-3 min-w-0">
        {(title || actions) && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {title && <h2 className="bt-section-title">{title}</h2>}
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
        )}
        {hint && <p className="text-dark-300 leading-6">{hint}</p>}
        <div className="space-y-4 min-w-0 overflow-x-auto">{children}</div>
      </section>
    );
  }
  return (
    <div className="bg-dark-800 border border-dark-600 rounded-lg p-5 space-y-4 min-w-0 overflow-x-auto">
      {(title || actions) && (
        <div className="flex items-start justify-between gap-4">
          <div>
            {title && <h2 className="text-dark-50 font-semibold">{title}</h2>}
            {hint && <p className="text-dark-300 text-sm mt-1">{hint}</p>}
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </div>
      )}
      {children}
    </div>
  );
}

export function Btn({
  children, onClick, kind = "primary", disabled, type = "button",
}: { children: ReactNode; onClick?: () => void; kind?: "primary" | "ghost" | "danger"; disabled?: boolean; type?: "button" | "submit" }) {
  if (isBt()) {
    return <button type={type} onClick={onClick} disabled={disabled} className={`bt-btn bt-btn-${kind === "ghost" ? "default" : kind}`}>{children}</button>;
  }
  const cls =
    kind === "primary"
      ? "bg-rust-500 text-dark-950 font-bold hover:bg-rust-400"
      : kind === "danger"
        ? "border border-danger-500/50 text-danger-400 hover:bg-danger-500/10"
        : "border border-dark-600 text-dark-100 hover:bg-dark-700";
  return (
    <button type={type} onClick={onClick} disabled={disabled} className={`px-4 py-2 rounded-lg text-sm whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${cls}`}>
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const inDialog = useContext(InDialog);
  if (inDialog) return <BtRow label={label} hint={hint}>{children}</BtRow>;
  return (
    <label className="block space-y-1">
      <span className="text-dark-100 text-sm">{label}</span>
      {children}
      {hint && <span className="block text-dark-300 text-xs">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex items-center gap-2 text-sm text-dark-100 cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-rust-500 w-4 h-4" />
      {label}
    </label>
  );
}

/** 宝塔风格下，页面上的成功/失败提示浮在最上面（弹窗开着也看得见），可以点 × 收起；
 *  内容变了会重新出现。弹窗里的提示和说明性的提示留在原位。 */
function BtNoticeBox({ kind, children }: { kind: "error" | "ok" | "info"; children: ReactNode }) {
  const inDialog = useContext(InDialog);
  const [hidden, setHidden] = useState<ReactNode>(null);
  const float = !inDialog && kind !== "info";
  if (float && hidden === children) return null;
  return (
    <div role={kind === "error" ? "alert" : "status"} className={`bt-notice bt-notice-${kind} whitespace-pre-wrap${float ? " bt-toast" : ""}`}>
      <div className="flex-1 min-w-0">{children}</div>
      {float && <button type="button" className="bt-link shrink-0" onClick={() => setHidden(children)} aria-label="关闭提示">×</button>}
    </div>
  );
}

export function Notice({ kind, children }: { kind: "error" | "ok" | "info"; children: ReactNode }) {
  if (isBt()) return <BtNoticeBox kind={kind}>{children}</BtNoticeBox>;
  const cls =
    kind === "error" ? "border-danger-500/40 bg-danger-500/10 text-danger-400" : kind === "ok" ? "border-rust-500/40 bg-rust-500/10 text-rust-400" : "border-dark-600 bg-dark-900 text-dark-200";
  return <div role={kind === "error" ? "alert" : "status"} className={`border rounded-lg px-4 py-3 text-sm whitespace-pre-wrap ${cls}`}>{children}</div>;
}

export function Badge({ tone, children }: { tone: "ok" | "bad" | "warn" | "mute"; children: ReactNode }) {
  const cls = { ok: "bg-rust-500/15 text-rust-400", bad: "bg-danger-500/15 text-danger-400", warn: "bg-warn-500/15 text-warn-400", mute: "bg-dark-700 text-dark-200" }[tone];
  return <span className={`inline-block px-2 py-0.5 rounded text-xs whitespace-nowrap ${cls}`}>{children}</span>;
}

/** Load something, keep its error, and offer a reload. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(() => {
    setLoading(true);
    return fn()
      .then((d) => { setData(d); setError(""); })
      .catch((e) => setError(errText(e)))
      .finally(() => setLoading(false));
  }, deps);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

/** Lines of a textarea as a trimmed list, and back. */
export const toLines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
export const fromLines = (a: string[] | undefined) => (a ?? []).join("\n");
