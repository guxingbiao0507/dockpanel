// 界面模式：「宝塔风格」（本分支的默认）或原版界面。只是外壳、菜单和配色不同，
// 页面和接口是同一套；选择记在浏览器里，随时可以切回去。
import "./bt.css";

export type UiMode = "bt" | "orig";

const KEY = "dpplus-ui";
/** 模式变化后在 window 上触发。 */
export const UI_EVENT = "dpplus-ui-change";

export function getUiMode(): UiMode {
  try {
    return localStorage.getItem(KEY) === "orig" ? "orig" : "bt";
  } catch {
    return "bt";
  }
}

/** 把模式落到 <html> 的属性上。宝塔风格用自己的一套浅色配色（主题名 bt），但不改用户存下的主题：
 *  切回原版时，原来选的主题原样回来。 */
export function applyUiMode(): void {
  const root = document.documentElement;
  if (getUiMode() === "bt") {
    root.setAttribute("data-ui", "bt");
    root.setAttribute("data-theme", "bt");
    root.setAttribute("data-color-scheme", "light");
    return;
  }
  root.removeAttribute("data-ui");
  let theme = "midnight";
  try {
    theme = localStorage.getItem("dp-theme") || "midnight";
  } catch {
    // 读不到存储：用原版的默认主题
  }
  if (theme === "dark") theme = "midnight";
  if (theme === "light") theme = "arctic";
  if (theme === "nexus") theme = "clean";
  if (theme === "nexus-dark") theme = "clean-dark";
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-color-scheme", theme === "clean" || theme === "arctic" ? "light" : "dark");
}

export function setUiMode(next: UiMode): void {
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // 存不了也照样切换，只是刷新后回到默认
  }
  applyUiMode();
  window.dispatchEvent(new Event(UI_EVENT));
}

// main.tsx 在自己的模块体里按存下的主题设置 <html>；这里排在它之后、首次绘制之前执行。
queueMicrotask(applyUiMode);
// 在设置页换主题时，原版会直接改 <html>：宝塔风格下把它改回来。
window.addEventListener("dp-theme-change", () => {
  if (getUiMode() === "bt") applyUiMode();
});
