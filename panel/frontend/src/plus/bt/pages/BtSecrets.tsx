// 宝塔式的「密钥管理」页（管理员）：密钥库表格，点开是库里的密钥，值默认遮住。
// 数据和操作走原版的 /api/secrets。值只在点「显示」时才取，只留在这个弹窗的内存里，关掉就清除。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Vault { id: string; name: string; description: string | null; site_id: string | null; created_at: string }
interface Secret { id: string; key: string; value: string; description: string | null; secret_type: string; auto_inject: boolean; version: number; updated_by: string | null; updated_at: string }
interface Version { id: string; version: number; changed_by: string | null; change_type: string; created_at: string }
interface Ask { title: string; text: string[]; ok: string; run: () => Promise<string> }
interface VaultForm { id: string | null; name: string; description: string; site_id: string }
interface SecretForm { edit: Secret | null; key: string; value: string; description: string; type: string; inject: boolean }

const TYPES = ["env", "api_key", "password", "certificate", "custom"];
const MASK = "••••••••";
const vaultKey = (v: Vault) => v.id;
const secretKey = (s: Secret) => s.id;
const versionKey = (v: Version) => v.id;

export default function BtSecrets() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [sites, setSites] = useState<{ id: string; domain: string }[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Vault | null>(null);
  const [secrets, setSecrets] = useState<Secret[] | null>(null);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [find, setFind] = useState("");
  const [vaultForm, setVaultForm] = useState<VaultForm | null>(null);
  const [secretForm, setSecretForm] = useState<SecretForm | null>(null);
  const [peek, setPeek] = useState(false);
  const [history, setHistory] = useState<{ secret: Secret; list: Version[] | null; error: string } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  // 当前打开的库；请求回来时库已经换了或关了，结果就丢掉
  const current = useRef("");

  const load = useCallback(async () => {
    try {
      setVaults(await api.get<Vault[]>("/secrets/vaults"));
      setLoadError("");
    } catch (e) {
      setLoadError(errText(e));
    }
  }, []);
  useEffect(() => {
    if (!isAdmin) return;
    void load();
    // 网站列表读不到不影响密钥库本身，只是选不了关联网站
    api.get<{ id: string; domain: string }[]>("/sites").then((s) => setSites(s.map(({ id, domain }) => ({ id, domain })))).catch(() => {});
    return () => { current.current = ""; };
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
      setBusy(false);
    }
  };
  const siteName = (id: string | null) => (id ? sites.find((s) => s.id === id)?.domain || t("已关联的网站", "Linked site") : "");
  const typeName = (k: string) => ({ env: t("环境变量", "Env variable"), api_key: t("API 密钥", "API key"), password: t("密码", "Password"), certificate: t("证书", "Certificate"), custom: t("其他", "Other") })[k] || k;

  const loadSecrets = async (vaultId: string) => {
    const list = await api.get<Secret[]>(`/secrets/vaults/${vaultId}/secrets`);
    if (current.current === vaultId) setSecrets(list);
  };
  const openVault = async (v: Vault) => {
    current.current = v.id;
    setOpen(v);
    setSecrets(null);
    setShown({});
    setFind("");
    setError("");
    setOk("");
    try {
      await loadSecrets(v.id);
    } catch (e) {
      if (current.current === v.id) setError(errText(e));
    }
  };
  const closeVault = () => {
    current.current = "";
    setOpen(null);
    setSecrets(null);
    setShown({});
    setError("");
    setOk("");
  };
  /** 后端只能整库取明文；这里只留下要看的那几条 */
  const readPlain = async (vaultId: string, ids: string[]) => {
    const list = await api.get<Secret[]>(`/secrets/vaults/${vaultId}/secrets?reveal=true`);
    return Object.fromEntries(list.filter((s) => ids.includes(s.id)).map((s) => [s.id, s.value]));
  };
  const reveal = (ids: string[]) => open && act(async () => {
    const got = await readPlain(open.id, ids);
    if (current.current === open.id) setShown((old) => ({ ...old, ...got }));
    return "";
  });
  const hide = (id: string) => setShown((old) => Object.fromEntries(Object.entries(old).filter(([k]) => k !== id)));
  const copy = (s: Secret) => open && act(async () => {
    const value = shown[s.id] ?? (await readPlain(open.id, [s.id]))[s.id];
    if (!value || value === MASK) throw new Error(t("这个值解不开，没有复制", "This value could not be decrypted; nothing was copied"));
    if (!navigator.clipboard) throw new Error(t("浏览器不允许复制（面板不是用 HTTPS 打开的），请点「显示」后手动复制", "The browser blocks copying (the panel is not on HTTPS); press Show and copy by hand"));
    await navigator.clipboard.writeText(value);
    return t(`${s.key} 的值已复制`, `Value of ${s.key} copied`);
  });

  const saveVault = async () => {
    if (!vaultForm || !vaultForm.name.trim() || busy) return;
    const f = vaultForm;
    const done = await act(async () => {
      // site_id 每次都送：null 表示取消关联，不送才是保持原样
      const body = { name: f.name.trim(), description: f.description.trim(), site_id: f.site_id || null };
      if (f.id) await api.put(`/secrets/vaults/${f.id}`, body);
      else await api.post("/secrets/vaults", body);
      return f.id ? t("密钥库已保存", "Vault saved") : t("密钥库已添加", "Vault added");
    });
    if (done) {
      setVaultForm(null);
      void load();
    }
  };
  const clash = !!secretForm && !secretForm.edit && (secrets || []).some((s) => s.key === secretForm.key.trim());
  const secretOk = !!secretForm && (!!secretForm.edit || (!!secretForm.key.trim() && !!secretForm.value && !clash));
  const saveSecret = async () => {
    if (!open || !secretForm || !secretOk || busy) return;
    const f = secretForm;
    const vaultId = open.id;
    const done = await act(async () => {
      if (f.edit) await api.put(`/secrets/vaults/${vaultId}/secrets/${f.edit.id}`, { value: f.value || undefined, description: f.description.trim() });
      else await api.post(`/secrets/vaults/${vaultId}/secrets`, { key: f.key.trim(), value: f.value, description: f.description.trim() || null, secret_type: f.type, auto_inject: f.inject });
      if (f.edit) hide(f.edit.id);
      await loadSecrets(vaultId);
      return f.edit ? t("密钥已保存", "Secret saved") : t("密钥已加密保存", "Secret stored encrypted");
    });
    if (done) setSecretForm(null);
  };

  // 部署成功后，后端把关联到这个网站的所有「自动写入」密钥拼成一份新的 .env，整个替换原文件
  const injectWarn = t("注意：每次部署成功后，网站的 .env 会被整个替换成只含这些密钥的内容，原来手动写在 .env 里的其他变量会丢失。请把需要的变量都放进密钥库。", "Careful: after each successful deploy the site's .env is replaced as a whole by these secrets. Other variables written there by hand are lost, so keep every needed variable in the vault.");
  const askInject = (s: Secret) => {
    if (!open) return;
    const v = open;
    const next = !s.auto_inject;
    setAsk({
      title: next ? t("开启自动写入", "Enable auto-inject") : t("关闭自动写入", "Disable auto-inject"), ok: next ? t("开启", "Enable") : t("关闭", "Disable"),
      text: next
        ? [v.site_id ? t(`开启后，「${siteName(v.site_id)}」每次部署成功都会把 ${s.key} 写进 .env。`, `${s.key} will be written into the .env of ${siteName(v.site_id)} after each successful deploy.`) : t("这个密钥库没有关联网站，开启后也不会写到任何地方，关联网站后才生效。", "This vault is not linked to a site, so nothing is written until you link one."), injectWarn]
        : [t(`关闭后，下次部署写入的 .env 里不再有 ${s.key}；如果没有其他自动写入的密钥，.env 就不再改动。现在的 .env 不变。`, `The next deploy leaves ${s.key} out of the .env; with no other auto-inject secret the file is left alone. The current .env does not change.`)],
      run: async () => {
        await api.put(`/secrets/vaults/${v.id}/secrets/${s.id}`, { auto_inject: next });
        await loadSecrets(v.id);
        return next ? t("已开启自动写入", "Auto-inject enabled") : t("已关闭自动写入", "Auto-inject disabled");
      },
    });
  };
  const askDeleteVault = (v: Vault) => setAsk({
    title: t("删除密钥库", "Delete vault"), ok: t("删除", "Delete"),
    text: [
      t(`确定删除密钥库「${v.name}」吗？里面的全部密钥和修改记录会一起删除，不能恢复。`, `Delete the vault ${v.name}? All its secrets and their history are deleted for good.`),
      t("建站时自动生成的网站后台密码可能也存在里面，删除前请先确认已经记下来。已经写进网站 .env 的内容不会变。", "It may hold the admin password generated when a site was created, so note that down first. Values already written to a site's .env stay."),
    ],
    run: async () => {
      await api.delete(`/secrets/vaults/${v.id}`);
      void load();
      return t(`密钥库 ${v.name} 已删除`, `${v.name} deleted`);
    },
  });
  const askDeleteSecrets = (list: Secret[]) => {
    if (!open) return;
    const v = open;
    setAsk({
      title: t("删除密钥", "Delete secret"), ok: t("删除", "Delete"),
      text: [t(`确定删除 ${list.map((s) => s.key).join("、")} 吗？密钥和修改记录都会删除，不能恢复。已经写进网站 .env 的内容暂时不变，下次部署会按剩下的密钥重写。`, `Delete ${list.map((s) => s.key).join(", ")}? The value and its history are gone for good. A site's current .env stays until the next deploy rewrites it from the remaining secrets.`)],
      run: async () => {
        const failed: string[] = [];
        for (const s of list) await api.delete(`/secrets/vaults/${v.id}/secrets/${s.id}`).catch((e) => failed.push(`${s.key}: ${errText(e)}`));
        await loadSecrets(v.id);
        if (failed.length) throw new Error(t(`${failed.length} 个删除失败：`, `${failed.length} failed: `) + failed.join("; "));
        return t("密钥已删除", "Secret deleted");
      },
    });
  };
  const openHistory = (s: Secret) => {
    if (!open) return;
    setHistory({ secret: s, list: null, error: "" });
    const put = (list: Version[] | null, err: string) => setHistory((h) => (h && h.secret.id === s.id ? { ...h, list, error: err } : h));
    api.get<Version[]>(`/secrets/vaults/${open.id}/secrets/${s.id}/versions`).then((l) => put(l, "")).catch((e) => put(null, errText(e)));
  };

  const vaultColumns: BtColumn<Vault>[] = [
    { key: "name", title: t("密钥库", "Vault"), sort: (v) => v.name, render: (v) => <button type="button" className="bt-link font-medium" onClick={() => { void openVault(v); }}>{v.name}</button> },
    { key: "site", title: t("关联网站", "Linked site"), sort: (v) => siteName(v.site_id), render: (v) => (v.site_id ? siteName(v.site_id) : <span className="text-dark-300">{t("未关联", "Not linked")}</span>) },
    { key: "desc", title: t("备注", "Notes"), render: (v) => v.description || "-" },
    { key: "at", title: t("创建时间", "Created"), sort: (v) => v.created_at, render: (v) => localTime(v.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (v) => <BtActions actions={[
        { label: t("密钥", "Secrets"), onClick: () => { void openVault(v); } },
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setVaultForm({ id: v.id, name: v.name, description: v.description || "", site_id: v.site_id || "" }); } },
        { label: t("删除", "Delete"), danger: true, onClick: () => askDeleteVault(v) },
      ]} />,
    },
  ];
  const secretColumns: BtColumn<Secret>[] = [
    { key: "key", title: t("名称", "Key"), sort: (s) => s.key, render: (s) => <span className="font-mono font-medium" title={s.description || undefined}>{s.key}</span> },
    {
      key: "value", title: t("值", "Value"),
      render: (s) => {
        const v = shown[s.id];
        return (
          <span className="inline-flex items-start gap-2">
            {v === undefined ? <span className="font-mono">{MASK}</span> : v === MASK ? <span className="text-danger-500">{t("解不开", "Cannot decrypt")}</span> : <span className="font-mono break-all whitespace-pre-wrap max-w-72 max-h-32 overflow-auto">{v}</span>}
            <BtActions actions={[
              v === undefined ? { label: t("显示", "Show"), disabled: busy, onClick: () => { void reveal([s.id]); } } : { label: t("遮住", "Hide"), onClick: () => hide(s.id) },
              { label: t("复制", "Copy"), disabled: busy, onClick: () => { void copy(s); } },
            ]} />
          </span>
        );
      },
    },
    { key: "desc", title: t("备注", "Notes"), render: (s) => s.description || "-" },
    { key: "type", title: t("类型", "Type"), sort: (s) => s.secret_type, render: (s) => typeName(s.secret_type) },
    { key: "inject", title: t("自动写入 .env", "Auto-inject"), sort: (s) => (s.auto_inject ? 0 : 1), render: (s) => <BtState on={s.auto_inject} onText={t("开启", "On")} offText={t("关闭", "Off")} onClick={() => askInject(s)} title={t("点击切换", "Click to toggle")} /> },
    { key: "at", title: t("修改时间", "Updated"), sort: (s) => s.updated_at, render: (s) => <span title={s.updated_by || undefined}>{localTime(s.updated_at)}</span> },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => <BtActions actions={[
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setPeek(false); setSecretForm({ edit: s, key: s.key, value: "", description: s.description || "", type: s.secret_type, inject: s.auto_inject }); } },
        { label: t("记录", "History"), onClick: () => openHistory(s) },
        { label: t("删除", "Delete"), danger: true, onClick: () => askDeleteSecrets([s]) },
      ]} />,
    },
  ];
  const versionColumns: BtColumn<Version>[] = [
    { key: "v", title: t("版本", "Version"), sort: (v) => v.version, render: (v) => `v${v.version}` },
    { key: "kind", title: t("操作", "Change"), render: (v) => ({ create: t("添加", "Created"), update: t("修改", "Updated"), rotate: t("轮换", "Rotated") })[v.change_type] || v.change_type },
    { key: "by", title: t("操作人", "By"), render: (v) => v.changed_by || t("系统", "System") },
    { key: "at", title: t("时间", "Time"), sort: (v) => v.created_at, render: (v) => localTime(v.created_at) },
  ];

  const q = search.trim().toLowerCase();
  const all = vaults || [];
  const rows = all.filter((v) => !q || v.name.toLowerCase().includes(q) || siteName(v.site_id).toLowerCase().includes(q) || (v.description || "").toLowerCase().includes(q));
  const f = find.trim().toLowerCase();
  const list = (secrets || []).filter((s) => !f || s.key.toLowerCase().includes(f) || (s.description || "").toLowerCase().includes(f));
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "vaults", label: t("密钥库", "Vaults"), count: vaults ? all.length : undefined }]} active="vaults" onChange={() => {}}
        right={<Link className="bt-link" to="/secrets?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard>
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("密钥库加载失败：", "Failed to load vaults: ")}{loadError}</BtNotice></div>}
        {!open && !vaultForm && notices}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setVaultForm({ id: null, name: "", description: "", site_id: "" }); }}>{t("添加密钥库", "Add vault")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入名称或网站", "Search vaults")} />
          <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={rows} columns={vaultColumns} rowKey={vaultKey} loading={vaults === null && !loadError} empty={vaults === null ? t("加载失败", "Failed to load") : t("没有密钥库", "No vaults")} />
        <ul className="bt-tips mt-3">
          <li>{t("密钥加密保存，这里只列出你自己的密钥库。新建网站时会自动建一个关联的密钥库。", "Values are stored encrypted; only your own vaults are listed. Creating a site creates a linked vault.")}</li>
          <li>{t("密钥库关联网站后，开启了「自动写入」的密钥会在每次部署成功后写进网站的 .env；没有关联网站就不会写到任何地方。", "With a linked site, secrets marked auto-inject are written to its .env after each successful deploy. An unlinked vault writes nowhere.")}</li>
          <li>{injectWarn}</li>
        </ul>
      </BtCard>

      {open && (
        <BtDialog title={t(`密钥：${open.name}`, `Secrets: ${open.name}`)} width={1080} onClose={closeVault}>
          {!secretForm && notices}
          <BtToolbar>
            <BtBtn kind="primary" disabled={secrets === null} onClick={() => { setError(""); setPeek(false); setSecretForm({ edit: null, key: "", value: "", description: "", type: "env", inject: false }); }}>{t("添加密钥", "Add secret")}</BtBtn>
            <BtBtn disabled={busy || !secrets?.length} onClick={() => { if (Object.keys(shown).length) setShown({}); else void reveal((secrets || []).map((s) => s.id)); }}>{Object.keys(shown).length ? t("全部遮住", "Hide all") : t("全部显示", "Show all")}</BtBtn>
            <span className="flex-1" />
            <BtSearch value={find} onChange={setFind} placeholder={t("请输入密钥名称", "Search secrets")} />
          </BtToolbar>
          <BtTable rows={list} columns={secretColumns} rowKey={secretKey} loading={secrets === null && !error} empty={secrets === null ? t("加载失败", "Failed to load") : t("没有密钥", "No secrets")}
            batch={[{ key: "delete", label: t("删除", "Delete"), run: askDeleteSecrets }]} />
        </BtDialog>
      )}

      {vaultForm && (
        <BtDialog title={vaultForm.id ? t("编辑密钥库", "Edit vault") : t("添加密钥库", "Add vault")} width={560} onClose={() => setVaultForm(null)}
          footer={<><BtBtn onClick={() => setVaultForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!vaultForm.name.trim() || busy} onClick={() => { void saveVault(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("名称", "Name")} required><input className="bt-input" autoFocus maxLength={100} value={vaultForm.name} onChange={(e) => setVaultForm({ ...vaultForm, name: e.target.value })} /></BtRow>
          <BtRow label={t("备注", "Notes")}><input className="bt-input" maxLength={500} value={vaultForm.description} onChange={(e) => setVaultForm({ ...vaultForm, description: e.target.value })} /></BtRow>
          <BtRow label={t("关联网站", "Linked site")} hint={<>{t("自动写入的密钥会写进这个网站的 .env。网站删除时，关联的密钥库会一起删除。", "Auto-inject secrets go into this site's .env. Deleting the site deletes the linked vault too.")}<br />{injectWarn}</>}>
            <select className="bt-select" value={vaultForm.site_id} onChange={(e) => setVaultForm({ ...vaultForm, site_id: e.target.value })}>
              <option value="">{t("不关联", "Not linked")}</option>
              {vaultForm.site_id && !sites.some((s) => s.id === vaultForm.site_id) && <option value={vaultForm.site_id}>{t("现在关联的网站（不在当前列表里）", "Currently linked site (not in this list)")}</option>}
              {sites.map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}
            </select>
          </BtRow>
        </BtDialog>
      )}

      {secretForm && (
        <BtDialog title={secretForm.edit ? t(`编辑密钥：${secretForm.key}`, `Edit secret: ${secretForm.key}`) : t("添加密钥", "Add secret")} width={600} onClose={() => setSecretForm(null)}
          footer={<><BtBtn onClick={() => setSecretForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!secretOk || busy} onClick={() => { void saveSecret(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {!secretForm.edit && (
            <>
              <BtRow label={t("名称", "Key")} required hint={clash ? <span className="text-danger-500">{t("这个密钥库里已经有同名的密钥", "This vault already has a secret with that key")}</span> : t("保存后不能改名。", "It cannot be renamed later.")}><input className="bt-input font-mono" autoFocus maxLength={200} value={secretForm.key} onChange={(e) => setSecretForm({ ...secretForm, key: e.target.value })} placeholder="API_KEY" /></BtRow>
              <BtRow label={t("类型", "Type")}><span><select className="bt-select" value={secretForm.type} onChange={(e) => setSecretForm({ ...secretForm, type: e.target.value })}>{TYPES.map((k) => <option key={k} value={k}>{typeName(k)}</option>)}</select></span></BtRow>
            </>
          )}
          <BtRow label={secretForm.edit ? t("新的值", "New value") : t("值", "Value")} required={!secretForm.edit} hint={secretForm.edit ? t("留空表示不改。改了以后旧的值不能找回。", "Blank keeps the current value. A replaced value cannot be recovered.") : undefined}>
            {secretForm.type === "certificate"
              ? <textarea className="bt-input bt-code" rows={6} spellCheck={false} value={secretForm.value} onChange={(e) => setSecretForm({ ...secretForm, value: e.target.value })} />
              : <span className="flex gap-2"><input className="bt-input font-mono" type={peek ? "text" : "password"} autoComplete="new-password" value={secretForm.value} onChange={(e) => setSecretForm({ ...secretForm, value: e.target.value })} /><BtBtn onClick={() => setPeek(!peek)}>{peek ? t("遮住", "Hide") : t("显示", "Show")}</BtBtn></span>}
          </BtRow>
          <BtRow label={t("备注", "Notes")}><input className="bt-input" maxLength={500} value={secretForm.description} onChange={(e) => setSecretForm({ ...secretForm, description: e.target.value })} /></BtRow>
          {!secretForm.edit && (
            <BtRow label={t("自动写入", "Auto-inject")} hint={secretForm.inject ? injectWarn : undefined}>
              <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={secretForm.inject} onChange={(e) => setSecretForm({ ...secretForm, inject: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("部署成功后写进关联网站的 .env", "Write into the linked site's .env after a successful deploy")}</label>
            </BtRow>
          )}
        </BtDialog>
      )}

      {history && (
        <BtDialog title={t(`修改记录：${history.secret.key}`, `History: ${history.secret.key}`)} width={620} onClose={() => setHistory(null)}>
          {history.error && <div className="mb-3"><BtNotice kind="error">{history.error}</BtNotice></div>}
          <BtTable rows={history.list || []} columns={versionColumns} rowKey={versionKey} loading={history.list === null && !history.error} empty={history.error ? t("加载失败", "Failed to load") : t("没有记录", "No history")} />
          <ul className="bt-tips mt-3"><li>{t("这里只记录谁在什么时候改过，不能查看或还原旧的值。", "Shows who changed it and when; old values cannot be viewed or restored.")}</li></ul>
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await act(ask.run); setAsk(null); }}>
          {ask.text.map((line) => <p key={line} className="mb-2">{line}</p>)}
        </BtConfirm>
      )}
    </BtPage>
  );
}
