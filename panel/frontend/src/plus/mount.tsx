import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import LangToggle from "./i18n/LangToggle";
import { getUiMode, setUiMode, UI_EVENT } from "./bt/mode";

/** The corner controls of the original interface: the 中 / EN switch and the way
 *  back to the BaoTa-style interface. Mounted on its own root so that none of
 *  upstream's three layouts has to be edited to host them. The BaoTa-style
 *  interface has its own "original interface" button in the top bar. */
function Corner() {
  const [mode, setMode] = useState(getUiMode);
  useEffect(() => {
    const sync = () => setMode(getUiMode());
    window.addEventListener(UI_EVENT, sync);
    return () => window.removeEventListener(UI_EVENT, sync);
  }, []);
  return (
    <div className="flex items-center gap-2">
      {mode !== "bt" && (
        <button
          type="button"
          data-no-i18n
          onClick={() => setUiMode("bt")}
          title="切换为宝塔风格界面（随时可以切回来）"
          className="px-2 py-1 bg-dark-700 text-dark-200 hover:bg-dark-600 rounded text-xs transition-colors"
        >
          宝塔风格
        </button>
      )}
      <LangToggle />
    </div>
  );
}

const host = document.createElement("div");
host.setAttribute("data-no-i18n", "");
host.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:60;opacity:.85";
document.body.appendChild(host);
createRoot(host).render(<Corner />);
