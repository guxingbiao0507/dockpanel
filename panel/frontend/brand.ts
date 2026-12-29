// 产品名。原版源码里写的都是 DockPanel，逐处改会让每次合并原版都冲突，所以在构建时统一替换显示用的文字。
// 不替换的：请求头（后端靠它识别）、“DockPanel v…”（那里说的是原版的新版本）、标识符里的 DockPanel。
import type { Plugin } from "vite";

export const BRAND = "QuickPanel";

export const rebrand = (s: string) => s
  .replace(/(?<!X-|"X-Requested-With": ")\bDockPanel\b(?! v[{$\d])/g, BRAND)
  .replace(/>Dock<\/span>/g, `>${BRAND.replace(/Panel$/, "")}</span>`);

export function brand(): Plugin {
  return {
    name: "plus-brand",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]src[\\/].*\.tsx?($|\?)/.test(id) || !code.includes("Dock")) return;
      const out = rebrand(code);
      if (out !== code) return { code: out, map: null };
    },
    transformIndexHtml: { order: "pre", handler: rebrand },
  };
}
