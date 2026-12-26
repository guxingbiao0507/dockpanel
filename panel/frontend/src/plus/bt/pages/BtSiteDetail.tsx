// /sites/{id} 整页：内容和「网站 → 设置」弹窗是同一份。
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../../api";
import { BtCard, BtNotice, BtPage, BtTabs, errText, useT } from "../kit";
import { SiteSettings, type Site } from "./BtSiteSettings";

export default function BtSiteDetail() {
  const t = useT();
  const { id = "" } = useParams<{ id: string }>();
  const [site, setSite] = useState<Site | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    api.get<Site>(`/sites/${id}`).then((s) => { setSite(s); setError(""); }).catch((e) => setError(errText(e)));
  }, [id]);
  useEffect(load, [load]);
  const shown = site?.id === id ? site : null;
  return (
    <BtPage>
      <BtTabs tabs={[{ key: "site", label: shown?.domain || t("站点设置", "Site settings") }]} active="site" onChange={() => {}}
        right={<><Link className="bt-link" to="/sites">{t("返回网站列表", "Back to websites")}</Link><Link className="bt-link" to={`/sites/${id}?view=orig`}>{t("原版页面", "Original page")}</Link></>} />
      {shown ? <SiteSettings key={id} inline site={shown} onChanged={load} onClose={() => {}} />
        : <BtCard>{error ? <BtNotice kind="error">{error}</BtNotice> : <div className="bt-empty">{t("加载中…", "Loading…")}</div>}</BtCard>}
    </BtPage>
  );
}
