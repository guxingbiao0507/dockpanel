// 宝塔式的「容器限制」页（管理员）：给单个账号限定容器数量、内存、CPU 和可用镜像。
// 数据和操作走原版的 /api/container-policies；没有策略的账号不受限制。
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Policy { id: string; user_id: string; user_email: string | null; max_containers: number; max_memory_mb: number; max_cpu_percent: number; allowed_images: string | null; updated_at: string; used: number }
interface Data { policies: Policy[]; servers_unreachable: number; unowned_containers?: number }
interface Account { id: string; email: string; role: string }
/** 数字先按文字存，边打边改不会被强行改成最小值 */
interface Form { edit: Policy | null; user_id: string; count: string; mem: string; cpu: string; images: string }

const rowKey = (p: Policy) => p.user_id;
const inRange = (s: string, min: number, max: number) => /^\d+$/.test(s.trim()) && Number(s) >= min && Number(s) <= max;
const memText = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

export default function BtContainerPolicies() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [data, setData] = useState<Data | null>(null);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [removing, setRemoving] = useState<Policy[] | null>(null);

  const load = useCallback(async () => {
    api.get<Account[]>("/users").then(setAccounts).catch(() => setAccounts(null));
    try {
      setData(await api.get<Data>("/container-policies"));
      setLoadError("");
    } catch (e) {
      setLoadError(errText(e));
    }
  }, []);
  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      setOk(await fn());
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      await load();
      setBusy(false);
    }
  };
  const okCount = !!form && inRange(form.count, 1, 1000);
  const okMem = !!form && inRange(form.mem, 128, 1048576);
  const okCpu = !!form && inRange(form.cpu, 10, 10000);
  const valid = !!form && !!form.user_id && okCount && okMem && okCpu && form.images.length <= 4096;
  const save = async () => {
    if (!form || !valid || busy) return;
    const f = form;
    const body = { max_containers: Number(f.count), max_memory_mb: Number(f.mem), max_cpu_percent: Number(f.cpu) };
    const done = await act(async () => {
      if (f.edit) {
        // 空字符串 = 清除镜像限制；送 null 会被当成「不改」
        await api.put(`/container-policies/${f.user_id}`, { ...body, allowed_images: f.images.trim() });
        return t("限制已保存", "Policy saved");
      }
      await api.post("/container-policies", { user_id: f.user_id, ...body, allowed_images: f.images.trim() || null });
      return t("限制已添加", "Policy added");
    });
    if (done) setForm(null);
  };
  const nameOf = (p: Policy) => p.user_email || p.user_id.slice(0, 8);
  const remove = async (list: Policy[]) => {
    await act(async () => {
      const failed: string[] = [];
      for (const p of list) await api.delete(`/container-policies/${p.user_id}`).catch((e) => failed.push(`${nameOf(p)}: ${errText(e)}`));
      if (failed.length) throw new Error(t(`${list.length - failed.length} 个成功，${failed.length} 个失败：`, `${list.length - failed.length} done, ${failed.length} failed: `) + failed.join("; "));
      return t("限制已删除", "Policy removed");
    });
    setRemoving(null);
  };
  const openEdit = (p: Policy) => {
    setError("");
    setForm({ edit: p, user_id: p.user_id, count: String(p.max_containers), mem: String(p.max_memory_mb), cpu: String(p.max_cpu_percent), images: p.allowed_images || "" });
  };

  const columns: BtColumn<Policy>[] = [
    { key: "user", title: t("账号", "Account"), sort: nameOf, render: (p) => <button type="button" className="bt-link font-medium" title={p.user_id} onClick={() => openEdit(p)}>{p.user_email || t(`未知账号 ${p.user_id.slice(0, 8)}`, `Unknown ${p.user_id.slice(0, 8)}`)}</button> },
    {
      key: "used", title: t("容器（已用 / 上限）", "Containers (used / max)"), sort: (p) => p.used / Math.max(1, p.max_containers),
      render: (p) => {
        const pct = p.max_containers ? Math.min(100, (p.used / p.max_containers) * 100) : 0;
        return <span className="bt-bar"><span className="bt-bar-track"><span style={{ width: `${pct}%`, background: pct >= 90 ? "#c62828" : pct >= 70 ? "#c2710c" : "#1f9d3d" }} /></span><span>{p.used} / {p.max_containers}</span></span>;
      },
    },
    { key: "mem", title: t("单个容器内存", "Memory each"), sort: (p) => p.max_memory_mb, render: (p) => memText(p.max_memory_mb) },
    { key: "cpu", title: t("单个容器 CPU", "CPU each"), sort: (p) => p.max_cpu_percent, render: (p) => t(`${p.max_cpu_percent}%（${+(p.max_cpu_percent / 100).toFixed(2)} 核）`, `${p.max_cpu_percent}% (${+(p.max_cpu_percent / 100).toFixed(2)} cores)`) },
    { key: "images", title: t("可用镜像", "Allowed images"), render: (p) => (p.allowed_images ? <span className="font-mono inline-block max-w-64 truncate align-bottom" title={p.allowed_images}>{p.allowed_images}</span> : <span className="text-dark-300">{t("不限", "Any")}</span>) },
    { key: "at", title: t("修改时间", "Updated"), sort: (p) => p.updated_at, render: (p) => localTime(p.updated_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (p) => <BtActions actions={[
        { label: t("编辑", "Edit"), onClick: () => openEdit(p) },
        { label: t("删除", "Delete"), danger: true, onClick: () => { setError(""); setRemoving([p]); } },
      ]} />,
    },
  ];

  const all = data?.policies || [];
  const q = search.trim().toLowerCase();
  const free = (accounts || []).filter((u) => !all.some((p) => p.user_id === u.id));
  const bad = (good: boolean, normal: string, range: string) => (good ? normal : <span className="text-danger-500">{t(`请填 ${range} 之间的整数`, `Whole number between ${range}`)}</span>);

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "list", label: t("容器限制", "Container policies"), count: data ? all.length : undefined }]} active="list" onChange={() => {}}
        right={<Link className="bt-link" to="/container-policies?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard>
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("加载失败：", "Failed to load: ")}{loadError}</BtNotice></div>}
        {error && !form && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        {!!data?.servers_unreachable && <div className="mb-3"><BtNotice kind="info">{t(`${data.servers_unreachable} 台服务器没有响应，下面的已用数量可能偏少。`, `${data.servers_unreachable} server(s) did not respond; the usage below may be too low.`)}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm({ edit: null, user_id: "", count: "10", mem: "4096", cpu: "400", images: "" }); }}>{t("添加限制", "Add policy")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入账号邮箱", "Search accounts")} />
          <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={all.filter((p) => !q || nameOf(p).toLowerCase().includes(q))} columns={columns} rowKey={rowKey} loading={data === null && !loadError} empty={data === null ? t("加载失败", "Failed to load") : t("没有设置限制，所有账号都不受限", "No policies; accounts are unrestricted")}
          batch={[{ key: "delete", label: t("删除", "Delete"), run: (p) => { setError(""); setRemoving(p); } }]} />
        <ul className="bt-tips mt-3">
          <li>{t("目前只有管理员能部署容器，给其他角色的账号设置限制没有实际作用。", "Only administrators can deploy containers, so a policy on any other account has nothing to restrict.")}</li>
          <li>{t("容器数量按这个账号在所有服务器上的总数算，只在从应用模板部署时检查；用编排（Compose）部署的不检查数量。", "Containers are counted across every server and checked on template deploys only; Compose and stacks are not counted against the limit.")}</li>
          <li>{t("内存和 CPU 是单个容器的上限，只在从模板部署时检查。镜像限制在模板部署、更换镜像、编排部署时都检查。", "Memory and CPU are per container, on template deploys. Allowed images are checked on template deploys, image changes, Compose and stacks.")}</li>
          {!!data?.unowned_containers && <li>{t(`另有 ${data.unowned_containers} 个容器没有记录归属账号，不计入任何人。`, `${data.unowned_containers} container(s) have no recorded owner and count against nobody.`)}</li>}
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={form.edit ? t(`编辑限制：${nameOf(form.edit)}`, `Edit policy: ${nameOf(form.edit)}`) : t("添加限制", "Add policy")} width={620} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!valid || busy} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {!form.edit && (
            <BtRow label={t("账号", "Account")} required hint={accounts === null ? <span className="text-danger-500">{t("账号列表读不到，请关掉后点「刷新」重试。", "The account list could not be read; close this and refresh.")}</span> : t("已经有限制的账号不在列表里。", "Accounts that already have a policy are not listed.")}>
              <select className="bt-select" value={form.user_id} onChange={(e) => setForm({ ...form, user_id: e.target.value })}>
                <option value="">{t("请选择账号", "Choose an account")}</option>
                {free.map((u) => <option key={u.id} value={u.id}>{u.email} ({u.role})</option>)}
              </select>
            </BtRow>
          )}
          <BtRow label={t("容器数量", "Containers")} required hint={bad(okCount, t("最多能部署几个容器。", "How many containers may be deployed."), "1 - 1000")}><input className="bt-input" style={{ width: 160 }} inputMode="numeric" value={form.count} onChange={(e) => setForm({ ...form, count: e.target.value })} /></BtRow>
          <BtRow label={t("内存（MB）", "Memory (MB)")} required hint={bad(okMem, t("单个容器最多用多少内存，1024 = 1 GB。", "Per container; 1024 = 1 GB."), "128 - 1048576")}><input className="bt-input" style={{ width: 160 }} inputMode="numeric" value={form.mem} onChange={(e) => setForm({ ...form, mem: e.target.value })} /></BtRow>
          <BtRow label="CPU（%）" required hint={bad(okCpu, t("单个容器的上限，100 = 1 核，400 = 4 核。", "Per container; 100 = 1 core, 400 = 4 cores."), "10 - 10000")}><input className="bt-input" style={{ width: 160 }} inputMode="numeric" value={form.cpu} onChange={(e) => setForm({ ...form, cpu: e.target.value })} /></BtRow>
          <BtRow label={t("可用镜像", "Allowed images")} hint={form.images.length > 4096 ? <span className="text-danger-500">{t("最多 4096 个字符", "4096 characters at most")}</span> : t("逗号分隔，留空不限。写 nginx 允许它的所有版本，写 nginx:1.27 只允许这个版本，写 ghcr.io/myorg/* 允许这个仓库下的所有镜像；也可以写应用模板的 id。", "Comma separated; blank = any. nginx allows every tag, nginx:1.27 only that one, ghcr.io/myorg/* everything under that prefix. A template id works too.")}>
            <textarea className="bt-input bt-code" rows={3} value={form.images} onChange={(e) => setForm({ ...form, images: e.target.value })} placeholder="postgres, redis, nginx:1.27, ghcr.io/myorg/*" />
          </BtRow>
        </BtDialog>
      )}

      {removing && (
        <BtConfirm title={t("删除限制", "Delete policy")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)} onOk={() => { void remove(removing); }}>
          <p>{t(`确定删除 ${removing.map(nameOf).join("、")} 的容器限制吗？删除后立即不再单独限制他的容器数量、内存、CPU 和镜像。正在运行的容器不受影响；要恢复限制需要重新添加。`, `Delete the policy of ${removing.map(nameOf).join(", ")}? Container count, memory, CPU and images are unrestricted at once. Running containers are not affected; add the policy again to restore it.`)}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
