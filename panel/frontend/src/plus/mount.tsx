import { createRoot } from "react-dom/client";
import LangToggle from "./i18n/LangToggle";

/** The 中 / EN switch, in a corner of every page. Mounted on its own root so
 *  that none of upstream's three layouts has to be edited to host it. */
const host = document.createElement("div");
host.setAttribute("data-no-i18n", "");
host.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:60;opacity:.85";
document.body.appendChild(host);
createRoot(host).render(<LangToggle />);
