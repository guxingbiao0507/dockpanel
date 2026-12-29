// Side-effect entry of the fork's i18n layer. Imported once from main.tsx.
//
// English users pay for this file and runtime.ts only: the dictionary is a
// separate chunk that is requested when (and only when) the language is zh-CN.

import { createRuntime, createTranslator, type Translator } from "./runtime";

export type Lang = "en" | "zh-CN";

const STORAGE_KEY = "dp-lang";
/** Fired on `window` after the language changed; `detail` is the new Lang. */
export const LANG_EVENT = "dp-lang-change";

function detect(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "zh-CN" || stored === "en") return stored;
  } catch {
    // storage blocked: fall through to the browser language
  }
  return typeof navigator !== "undefined" && /^zh\b/i.test(navigator.language || "") ? "zh-CN" : "en";
}

let lang: Lang = detect();
// Inside `font-mono` only exact dictionary hits are translated. Pass
// { monoPatterns: "numeric" } to also allow digit-only rules there
// ("3 registered", "5d since last backup"); see README.md.
const runtime = createRuntime();
let dictionary: Promise<Translator> | null = null;

function loadDictionary(): Promise<Translator> {
  if (!dictionary) {
    dictionary = import("./zh-CN").then((m) => {
      // 字典里的产品名在构建时换掉了，后端返回的文字里可能还是原名，先换成一样的再查
      const tr = createTranslator(m.exact, m.patterns);
      return { ...tr, translate: (text, ...rest) => tr.translate(text.replace(/\bDock(?=Panel\b)/g, "Quick"), ...rest) };
    });
    // a failed chunk load must not stick: the next switch tries again
    dictionary.catch(() => { dictionary = null; });
  }
  return dictionary;
}

function apply(): void {
  document.documentElement.setAttribute("lang", lang === "zh-CN" ? "zh-CN" : "en");
  if (lang !== "zh-CN") {
    runtime.disable();
    return;
  }
  loadDictionary().then(
    (translator) => { if (lang === "zh-CN") runtime.enable(translator); },
    () => { /* stay in English */ },
  );
}

export function getLang(): Lang {
  return lang;
}

export function setLang(next: Lang): void {
  if (next !== "en" && next !== "zh-CN") return;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // not persisted, still applied for this page
  }
  if (next === lang) return;
  lang = next;
  apply();
  window.dispatchEvent(new CustomEvent<Lang>(LANG_EVENT, { detail: next }));
}

/**
 * Translate one string on demand (for the fork's own pages and for strings
 * that never reach the DOM). Returns the input while the language is English,
 * while the dictionary is still loading, or when there is no entry.
 */
export function t(text: string): string {
  return runtime.t(text);
}

// Native dialogs are not part of the DOM, so the observer never sees them.
for (const name of ["alert", "confirm", "prompt"] as const) {
  const native = window[name] as (...args: unknown[]) => unknown;
  (window as unknown as Record<string, unknown>)[name] = function (this: unknown, message?: unknown, ...rest: unknown[]) {
    return native.call(window, typeof message === "string" ? t(message) : message, ...rest);
  };
}

// Follow a switch made in another tab.
window.addEventListener("storage", (e) => {
  if (e.key !== STORAGE_KEY) return;
  const next = detect();
  if (next === lang) return;
  lang = next;
  apply();
  window.dispatchEvent(new CustomEvent<Lang>(LANG_EVENT, { detail: next }));
});

if (document.body) apply();
else document.addEventListener("DOMContentLoaded", apply, { once: true });
