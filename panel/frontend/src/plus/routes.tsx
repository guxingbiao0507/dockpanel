import { lazy } from "react";
import { Route } from "react-router-dom";

const PlusSites = lazy(() => import("./pages/PlusSites"));
const SitePlus = lazy(() => import("./pages/SitePlus"));
const PlusPhp = lazy(() => import("./pages/PlusPhp"));
const PlusCron = lazy(() => import("./pages/PlusCron"));

/** Rendered inside upstream's `<Route element={<LayoutShell />}>`. */
export const plusRoutes = (
  <>
    <Route path="/plus/sites" element={<PlusSites />} />
    <Route path="/plus/sites/:id" element={<SitePlus />} />
    <Route path="/plus/php" element={<PlusPhp />} />
    <Route path="/plus/cron" element={<PlusCron />} />
  </>
);
