import "./clipboard";
import { lazy } from "react";
import { Navigate, Route } from "react-router-dom";
import "./mount";

const PlusSites = lazy(() => import("./pages/PlusSites"));
const SitePlus = lazy(() => import("./pages/SitePlus"));
const PlusPhp = lazy(() => import("./pages/PlusPhp"));
const PlusCron = lazy(() => import("./pages/PlusCron"));
const PlusEdge = lazy(() => import("./pages/PlusEdge"));
const PlusPages = lazy(() => import("./pages/PlusPages"));
const PlusGuard = lazy(() => import("./pages/PlusGuard"));
const PlusWorkers = lazy(() => import("./pages/PlusWorkers"));
const PlusOffsite = lazy(() => import("./pages/PlusOffsite"));
const PlusBtImport = lazy(() => import("./pages/PlusBtImport"));
const PlusWaf = lazy(() => import("./pages/PlusWaf"));
const PlusReport = lazy(() => import("./pages/PlusReport"));
const PlusSso = lazy(() => import("./pages/PlusSso"));
const PlusPlugins = lazy(() => import("./pages/PlusPlugins"));
const PlusManual = lazy(() => import("./pages/PlusManual"));
const PlusPush = lazy(() => import("./pages/PlusPush"));
const PlusBatch = lazy(() => import("./pages/PlusBatch"));
const PlusRelease = lazy(() => import("./pages/PlusRelease"));
const PlusRisk = lazy(() => import("./pages/PlusRisk"));
const PlusTermAudit = lazy(() => import("./pages/PlusTermAudit"));

/** Rendered inside upstream's `<Route element={<LayoutShell />}>`. */
export const plusRoutes = (
  <>
    {/* 宝塔风格的「文件」页由 BtLayout 接管；原版界面下文件管理在各站点里 */}
    <Route path="/plus/files" element={<Navigate to="/sites" replace />} />
    <Route path="/plus/sites" element={<PlusSites />} />
    <Route path="/plus/sites/:id" element={<SitePlus />} />
    <Route path="/plus/php" element={<PlusPhp />} />
    <Route path="/plus/cron" element={<PlusCron />} />
    <Route path="/plus/edge" element={<PlusEdge />} />
    <Route path="/plus/pages" element={<PlusPages />} />
    <Route path="/plus/guard" element={<PlusGuard />} />
    <Route path="/plus/workers" element={<PlusWorkers />} />
    <Route path="/plus/offsite" element={<PlusOffsite />} />
    <Route path="/plus/bt-import" element={<PlusBtImport />} />
    <Route path="/plus/waf" element={<PlusWaf />} />
    <Route path="/plus/report" element={<PlusReport />} />
    <Route path="/plus/sso" element={<PlusSso />} />
    <Route path="/plus/plugins" element={<PlusPlugins />} />
    <Route path="/plus/manual" element={<PlusManual />} />
    <Route path="/plus/push" element={<PlusPush />} />
    <Route path="/plus/batch" element={<PlusBatch />} />
    <Route path="/plus/release" element={<PlusRelease />} />
    <Route path="/plus/risk" element={<PlusRisk />} />
    <Route path="/plus/term-audit" element={<PlusTermAudit />} />
  </>
);
