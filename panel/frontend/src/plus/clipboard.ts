// 用 http 打开面板时浏览器没有 navigator.clipboard，面板里所有「复制」都会失败。
// 这里补一个只能写的：借一个看不见的输入框，走浏览器老的复制命令。
import { getLang } from "./i18n";

export async function writeText(text: string): Promise<void> {
  const before = document.activeElement as HTMLElement | null;
  const box = document.createElement("textarea");
  box.value = text;
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0";
  document.body.appendChild(box);
  box.select();
  let done = false;
  try {
    done = document.execCommand("copy");
  } finally {
    box.remove();
    before?.focus?.({ preventScroll: true });
  }
  if (!done) throw new Error(getLang() === "zh-CN" ? "浏览器不允许复制，请手动选中复制" : "The browser blocked copying; select and copy by hand");
}

if (!navigator.clipboard) Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
