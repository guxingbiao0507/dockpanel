import { useEffect, useState } from "react";
import LayoutShell from "../../components/LayoutShell";
import BtLayout from "./BtLayout";
import { getUiMode, UI_EVENT } from "./mode";

/** 外壳的入口：宝塔风格用 BtLayout，否则交给原版的 LayoutShell（它自己的三种布局照旧）。 */
export default function Shell() {
  const [mode, setMode] = useState(getUiMode);
  useEffect(() => {
    const sync = () => setMode(getUiMode());
    window.addEventListener(UI_EVENT, sync);
    return () => window.removeEventListener(UI_EVENT, sync);
  }, []);
  return mode === "bt" ? <BtLayout /> : <LayoutShell />;
}
