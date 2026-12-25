#!/usr/bin/env node
// Extracts candidate UI strings from the upstream sources and compares them
// with zh-CN.ts. Dependency-free on purpose: it has to run right after an
// upstream merge, before (or without) `npm ci`. See README.md in this folder.
//
//   node src/plus/i18n/tools/extract.mjs                 summary + missing + stale
//   node src/plus/i18n/tools/extract.mjs --json out.json full machine-readable dump
//   node src/plus/i18n/tools/extract.mjs --missing       only the missing strings
//   node src/plus/i18n/tools/extract.mjs --strict        exit 1 when something is missing
//
// The script is a small hand-written TSX scanner, not a parser. It understands
// comments, string / template / regex literals and JSX nesting well enough to
// tell "text a user reads" from "code", and it is deliberately generous: a
// string that turns out not to be UI text belongs in skip.mjs, with a reason.

import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const I18N = resolve(HERE, "..");
const SRC = resolve(I18N, "..", "..");

const SOURCES = [
  ["data", /\.ts$/],
  ["content", /\.ts$/],
  ["context", /\.tsx$/],
  ["hooks", /\.tsx?$/],
  ["utils", /\.tsx?$/],
  ["components", /\.tsx$/],
  ["pages", /\.tsx$/],
];
/** Single files next to the folders above. */
const SOURCE_FILES = ["api.ts", "constants.ts", "main.tsx"];
/** Object fields that hold identifiers even when they look like words. */
const CODE_FIELDS = new Set([
  "keywords", "iconName", "icon", "className", "to", "key", "id", "value", "type",
  "href", "path", "cmd", "command", "image", "slug", "color", "variant", "tone",
  "method", "kind", "mode", "tab", "role", "schedule", "cron", "env", "template",
  "compose", "yaml", "code", "snippet", "example", "regex", "pattern", "query", "sql",
]);

/** Attributes the runtime translates. */
const DOM_ATTRS = new Set(["placeholder", "title", "aria-label", "alt"]);
/** Component props / object fields that carry user-visible text. */
const TEXT_FIELDS = new Set([
  "label", "title", "desc", "description", "hint", "subtitle", "placeholder",
  "confirmLabel", "message", "text", "heading", "tooltip", "help", "helpText",
  "emptyText", "emptyMessage", "summary", "detail", "details", "note", "caption",
  "error", "warning", "info", "tagline", "blurb", "cta", "action", "actionLabel",
  "cancelLabel", "header", "body", "question", "answer", "why", "fix", "how",
  "what", "reason", "short", "long", "name", "tip", "prompt", "content",
  "ariaLabel", "category", "group", "section", "badge", "status", "unit",
  "children", "suffix", "prefix", "legend", "explain", "explanation", "risk",
  "impact", "advice", "recommendation", "remediation", "effect", "consequence",
  "surface", "more",
]);
/** Attributes whose string content is never text. */
const CODE_ATTRS = new Set([
  "className", "class", "style", "key", "id", "type", "htmlFor", "to", "href",
  "src", "value", "defaultValue", "d", "viewBox", "fill", "stroke", "role",
  "autoComplete", "method", "target", "rel", "strokeLinecap", "strokeLinejoin",
  "xmlns", "fillRule", "clipRule", "inputMode", "pattern", "accept", "lang",
  "dir", "tabIndex", "min", "max", "step", "width", "height", "x", "y", "cx",
  "cy", "r", "rx", "ry", "x1", "x2", "y1", "y2", "points", "transform",
  "preserveAspectRatio", "iconName", "icon", "variant", "size", "tone", "color",
  "align", "as", "path", "element", "rows", "cols", "wrap", "spellCheck",
  "autoCapitalize", "autoCorrect", "enterKeyHint", "loading", "decoding",
  "crossOrigin", "referrerPolicy", "sandbox", "scope", "colSpan", "rowSpan",
  "strokeWidth", "strokeDasharray", "strokeDashoffset", "opacity", "offset",
  "stopColor", "gradientUnits", "textAnchor", "dominantBaseline", "fontSize",
  "fontFamily", "fontWeight", "mode", "kind", "field", "tab", "testId", "form",
]);
/** Elements whose text the runtime never touches. */
const SKIP_TAGS = new Set(["code", "pre", "textarea", "script", "style", "kbd", "samp"]);
/** Call sites whose string arguments are identifiers, not text. */
const CODE_CALLEES = new Set([
  "getItem", "setItem", "removeItem", "addEventListener", "removeEventListener",
  "get", "post", "put", "patch", "delete", "del", "fetch", "request", "startsWith",
  "endsWith", "includes", "indexOf", "split", "join", "replace", "replaceAll",
  "match", "test", "has", "set", "append", "getAttribute", "setAttribute",
  "removeAttribute", "createElement", "querySelector", "querySelectorAll",
  "getElementById", "closest", "matches", "navigate", "lazy", "import", "require",
  "toLocaleString", "toLocaleDateString", "toLocaleTimeString", "padStart",
  "padEnd", "localeCompare", "dispatchEvent", "CustomEvent", "Event", "open",
  "encodeURIComponent", "URLSearchParams", "RegExp", "Blob", "File", "trimEnd",
  "useSearchParams", "searchParams", "log", "warn", "debug", "execCommand",
  "createElementNS", "WebSocket", "EventSource", "URL", "postMessage", "at",
  "lastIndexOf", "search", "slice", "substring", "Intl", "NumberFormat",
  "DateTimeFormat", "RelativeTimeFormat", "toFixed", "parseInt", "parseFloat",
  "getPropertyValue", "setProperty", "add", "remove", "toggle", "contains",
  "icon", "Icon", "cn", "clsx", "classNames", "loadTerminalTheme", "applyTheme",
]);
const EXPR_KEYWORDS = new Set([
  "return", "typeof", "case", "do", "else", "in", "of", "yield", "await", "new",
  "void", "delete", "throw", "default", "export", "extends",
]);

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", middot: "\u00b7",
  rarr: "\u2192", larr: "\u2190", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026",
  times: "\u00d7", copy: "\u00a9", bull: "\u2022", check: "\u2713", laquo: "\u00ab",
  raquo: "\u00bb", ldquo: "\u201c", rdquo: "\u201d", lsquo: "\u2018", rsquo: "\u2019",
  uarr: "\u2191", darr: "\u2193", harr: "\u2194", deg: "\u00b0", le: "\u2264",
  ge: "\u2265", ne: "\u2260", infin: "\u221e", plusmn: "\u00b1", trade: "\u2122",
  reg: "\u00ae", para: "\u00b6", sect: "\u00a7", zwnj: "\u200c", zwj: "\u200d",
  thinsp: "\u2009", ensp: "\u2002", emsp: "\u2003", lsaquo: "\u2039", rsaquo: "\u203a",
  crarr: "\u21b5", cross: "\u2717", approx: "\u2248", asymp: "\u2248",
};
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : m;
  });
}

/** JSX whitespace rule: trim every line, drop empty ones, join with one space. */
function jsxText(raw) {
  if (!raw.includes("\n")) return raw;
  const lines = raw.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i].replace(/\t/g, " ");
    if (i > 0) l = l.replace(/^ +/, "");
    if (i < lines.length - 1) l = l.replace(/ +$/, "");
    if (l) out.push(l);
  }
  return out.join(" ");
}

function unescapeJs(s) {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r?\n|[\s\S])/g, (m, e) => {
    if (e[0] === "u" && e[1] === "{") return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if (e[0] === "u" && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "x" && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e === "n") return "\n";
    if (e === "t") return "\t";
    if (e === "r") return "\r";
    if (e === "0") return "\0";
    if (e === "\n" || e === "\r\n") return "";
    return e;
  });
}

// ───────────────────────────── scanner ─────────────────────────────

function scanFile(file, src) {
  const out = [];
  const n = src.length;
  let i = 0;
  // Significant-token history, used to decide what a `<`, `/` or string means.
  let prev = "";
  let prev2 = "";
  let prev3 = "";
  const push = (t) => { prev3 = prev2; prev2 = prev; prev = t; };
  const lineOf = (pos) => {
    let l = 1;
    for (let k = 0; k < pos; k++) if (src.charCodeAt(k) === 10) l++;
    return l;
  };
  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
  const exprPosition = () => {
    if (prev === "") return true;
    if (EXPR_KEYWORDS.has(prev)) return true;
    if (/^[A-Za-z0-9_$]/.test(prev)) return false;
    if (prev === ")" || prev === "]" || prev === "}") return false;
    if (prev === "str") return false;
    return true;
  };
  const peekSig = (from) => {
    let k = from;
    for (;;) {
      while (k < n && /\s/.test(src[k])) k++;
      if (src[k] === "/" && src[k + 1] === "/") { while (k < n && src[k] !== "\n") k++; continue; }
      if (src[k] === "/" && src[k + 1] === "*") { k = src.indexOf("*/", k + 2); k = k < 0 ? n : k + 2; continue; }
      return k;
    }
  };

  function record(kind, text, pos, ctx, extra) {
    out.push({ kind, text, file, line: lineOf(pos), mono: !!ctx.mono, skipTag: ctx.skipTag || "", ...extra });
  }

  function readString(q) {
    const start = i;
    i++;
    while (i < n && src[i] !== q) {
      if (src[i] === "\\") i++;
      if (src[i] === "\n") break;
      i++;
    }
    const raw = src.slice(start + 1, i);
    i++;
    return unescapeJs(raw);
  }

  /** Template literal: returns { statics, exprs, alts } and scans nested code. */
  function readTemplate(ctx) {
    i++;
    const statics = [];
    const exprs = [];
    const alts = [];
    let cur = "";
    while (i < n && src[i] !== "`") {
      if (src[i] === "\\") { cur += src[i] + (src[i + 1] ?? ""); i += 2; continue; }
      if (src[i] === "$" && src[i + 1] === "{") {
        statics.push(unescapeJs(cur));
        cur = "";
        i += 2;
        const eStart = i;
        const mark = out.length;
        const saved = [prev, prev2, prev3];
        prev = "{"; prev2 = ""; prev3 = "";
        scanCode({ ...ctx, attr: "", field: "", inTpl: true, jsxChild: false }, "}");
        [prev, prev2, prev3] = saved;
        const eSrc = src.slice(eStart, i - 1);
        exprs.push(eSrc.trim());
        // String literals sitting directly in the placeholder expression are
        // the values it can take (`${n === 1 ? "" : "s"}`): keep them as the
        // samples used for coverage instead of as standalone candidates.
        const lits = out.slice(mark).filter((r) => r.kind !== "tpl" && r.kind !== "text");
        const isChoice = /\?[\s\S]*:/.test(eSrc) || /\|\||\?\?/.test(eSrc);
        alts.push(isChoice && lits.length ? lits.map((r) => r.text) : null);
        if (isChoice && /^[^?]*\?\s*(""|''|"e?s"|'e?s'|"ies"|"y")\s*:\s*(""|''|"e?s"|'e?s'|"ies"|"y")\s*$/.test(eSrc)) {
          out.length = mark;
        }
        continue;
      }
      cur += src[i];
      i++;
    }
    statics.push(unescapeJs(cur));
    i++;
    return { statics, exprs, alts };
  }

  function readRegex() {
    i++;
    let inClass = false;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "\n") break;
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) { i++; break; }
      i++;
    }
    while (i < n && /[a-z]/.test(src[i])) i++;
  }

  function classifyString(text, pos, end, ctx, parenCallee) {
    const nextPos = peekSig(end);
    const next = src[nextPos] ?? "";
    const next3 = src.slice(nextPos, nextPos + 3);
    let kind = "code";
    let why = "";
    const cmp = /^(===|!==|==|!=)$/.test(prev) || /^(===|!==)/.test(next3) || /^(==|!=)[^=]/.test(next3) || prev === "case";
    if (prev === "from" || prev === "import" || (prev === "(" && (prev2 === "import" || prev2 === "require"))) why = "import";
    else if (cmp) why = "comparison";
    else if (next === ":" && (prev === "{" || prev === ",") && !ctx.attrDirect) why = "object key";
    else if (prev === "[" && next === "]" && (/^[A-Za-z0-9_$)\]]/.test(prev2) || prev2 === "?.")) why = "index access";
    else if ((prev === "|" || (next === "|" && src[nextPos + 1] !== "|")) && !ctx.jsxChild) why = "type union";
    else if (prev === "as" || prev === "typeof") why = "type";
    else if (ctx.attr && CODE_ATTRS.has(ctx.attr)) why = `attribute ${ctx.attr}`;
    else if (ctx.attr && /^data-/.test(ctx.attr)) why = "data attribute";
    else if (prev === ":" && CODE_FIELDS.has(prev2) && (prev3 === "{" || prev3 === ",")) why = `field ${prev2}`;
    else if (parenCallee && CODE_CALLEES.has(parenCallee) && (prev === "(" || prev === ",")) why = `argument of ${parenCallee}()`;
    if (why) return { kind: "code", skip: why };

    if (ctx.attr && (DOM_ATTRS.has(ctx.attr) || TEXT_FIELDS.has(ctx.attr))) kind = "attr";
    else if (prev === ":" && TEXT_FIELDS.has(prev2) && (prev3 === "{" || prev3 === "," || prev3 === "")) kind = "field";
    else if (ctx.jsxChild) kind = "expr";
    else if (ctx.attrDirect) kind = "prop";
    return { kind, skip: "" };
  }

  /** Code until the closing delimiter of the current nesting level. */
  function scanCode(ctx, close) {
    const stack = [];
    while (i < n) {
      const c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
      if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
      if (c === '"' || c === "'") {
        const pos = i;
        const text = readString(c);
        const callee = stack.length ? stack[stack.length - 1].callee : "";
        const cls = classifyString(text, pos, i, ctx, callee);
        record(cls.kind, text, pos, ctx, { skip: cls.skip, prev, field: prev === ":" ? prev2 : "", callee });
        push("str");
        continue;
      }
      if (c === "`") {
        const pos = i;
        const p0 = prev;
        const p1 = prev2;
        const callee = stack.length ? stack[stack.length - 1].callee : "";
        const mark = out.length;
        const t = readTemplate(ctx);
        if (t.exprs.length === 0) {
          const saved = [prev, prev2, prev3];
          prev = p0; prev2 = p1;
          const cls = classifyString(t.statics[0], pos, i, ctx, callee);
          [prev, prev2, prev3] = saved;
          record(cls.kind, t.statics[0], pos, ctx, { skip: cls.skip, prev: p0, field: p0 === ":" ? p1 : "", callee });
        } else {
          let skip = "";
          if (ctx.attr && CODE_ATTRS.has(ctx.attr)) skip = `attribute ${ctx.attr}`;
          else if (callee && CODE_CALLEES.has(callee) && (p0 === "(" || p0 === ",")) skip = `argument of ${callee}()`;
          if (skip) out.length = mark;
          record("tpl", t.statics.map((s, k) => (k ? `{${k}}` : "") + s).join(""), pos, ctx, {
            skip, statics: t.statics, exprs: t.exprs, alts: t.alts, prev: p0, callee,
            strong: !!(ctx.jsxChild || (ctx.attr && (DOM_ATTRS.has(ctx.attr) || TEXT_FIELDS.has(ctx.attr))) || (p0 === ":" && TEXT_FIELDS.has(p1))),
          });
        }
        push("str");
        continue;
      }
      if (c === "/" && exprPosition()) { readRegex(); push("re"); continue; }
      if (c === "<" && exprPosition() && (isIdStart(src[i + 1] ?? "") || src[i + 1] === ">")) {
        // Generic arrow functions (`<T,>(x: T) => …`) are the one false positive.
        // `<T>(x: T) => …` also qualifies when no `</T>` follows.
        const near = src.slice(i, i + 60);
        const m = /^<([A-Za-z_$][\w$]*)\s*(,|=|extends\b)/.exec(near);
        const g = /^<([A-Z][A-Za-z0-9]*)>\s*\(/.exec(near);
        const generic = m || (g && !src.slice(i, i + 4000).includes("</" + g[1] + ">"));
        if (!generic) { scanJsx(ctx); push(")"); continue; }
      }
      if (isIdStart(c)) {
        let j = i + 1;
        while (j < n && isId(src[j])) j++;
        push(src.slice(i, j));
        i = j;
        continue;
      }
      if (/[0-9]/.test(c)) {
        let j = i + 1;
        while (j < n && /[0-9a-fA-FxXn._]/.test(src[j])) j++;
        push("0");
        i = j;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") {
        stack.push({ c, callee: c === "(" && /^[A-Za-z_$]/.test(prev) ? prev : "" });
        push(c);
        i++;
        continue;
      }
      if (c === ")" || c === "]" || c === "}") {
        if (stack.length === 0) {
          if (c === close) { i++; return; }
          i++;
          push(c);
          continue;
        }
        stack.pop();
        push(c);
        i++;
        continue;
      }
      // Operators: keep multi-character ones together, they matter for context.
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      if (three === "===" || three === "!==" || three === "...") { push(three); i += 3; continue; }
      if (["==", "!=", "=>", "&&", "||", "??", "?.", "<=", ">="].includes(two)) { push(two); i += 2; continue; }
      push(c);
      i++;
    }
  }

  function scanJsx(ctx) {
    // at '<'
    i++;
    let tag = "";
    while (i < n && /[A-Za-z0-9_$.:-]/.test(src[i])) tag += src[i++];
    let mono = ctx.mono;
    let selfClose = false;
    const lower = tag.toLowerCase();
    // attributes
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
      if (src[i] === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
      if (i >= n) return;
      if (src[i] === "/" && src[i + 1] === ">") { i += 2; selfClose = true; break; }
      if (src[i] === ">") { i++; break; }
      if (src[i] === "{") {
        i++;
        const saved = [prev, prev2, prev3];
        prev = "{"; prev2 = ""; prev3 = "";
        scanCode({ ...ctx, attr: "", attrDirect: false, jsxChild: false }, "}");
        [prev, prev2, prev3] = saved;
        continue;
      }
      let name = "";
      while (i < n && /[A-Za-z0-9_$:.-]/.test(src[i])) name += src[i++];
      if (!name) { i++; continue; }
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] !== "=") continue;
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] === '"' || src[i] === "'") {
        const pos = i;
        const q = src[i];
        const end = src.indexOf(q, i + 1);
        const text = decodeEntities(src.slice(i + 1, end));
        i = end + 1;
        if ((name === "className" || name === "class") && /(^|\s)font-mono(\s|$)/.test(text)) mono = true;
        const isText = DOM_ATTRS.has(name) || (TEXT_FIELDS.has(name) && name !== "name" && /^[A-Z]/.test(tag));
        const isCode = CODE_ATTRS.has(name) || /^data-/.test(name) || (!isText && !/^[A-Z]/.test(tag));
        record(isText ? "attr" : "prop", text, pos, { ...ctx, mono: false }, {
          skip: isText ? "" : isCode ? `attribute ${name}` : "", attr: name, tag,
        });
        continue;
      }
      if (src[i] === "{") {
        i++;
        const exprStart = i;
        const saved = [prev, prev2, prev3];
        prev = "{"; prev2 = ""; prev3 = "";
        scanCode({ ...ctx, attr: name, attrDirect: true, jsxChild: false, mono: false }, "}");
        [prev, prev2, prev3] = saved;
        if ((name === "className" || name === "class") && /(^|[\s"'`])font-mono([\s"'`]|$)/.test(src.slice(exprStart, i))) mono = true;
        continue;
      }
    }
    if (selfClose) return;
    const childCtx = {
      mono,
      skipTag: ctx.skipTag || (SKIP_TAGS.has(lower) ? lower : ""),
      attr: "",
      attrDirect: false,
      jsxChild: true,
    };
    // children
    let buf = "";
    let bufPos = i;
    const flush = () => {
      const text = decodeEntities(jsxText(buf));
      if (text.trim()) record("text", text, bufPos, childCtx, { skip: "", tag });
      buf = "";
    };
    while (i < n) {
      const c = src[i];
      if (c === "{") {
        flush();
        i++;
        const saved = [prev, prev2, prev3];
        prev = "{"; prev2 = ""; prev3 = "";
        scanCode(childCtx, "}");
        [prev, prev2, prev3] = saved;
        bufPos = i;
        continue;
      }
      if (c === "<") {
        flush();
        if (src[i + 1] === "/") {
          const e = src.indexOf(">", i);
          i = e < 0 ? n : e + 1;
          return;
        }
        scanJsx(childCtx);
        bufPos = i;
        continue;
      }
      if (!buf) bufPos = i;
      buf += c;
      i++;
    }
  }

  scanCode({ mono: false, skipTag: "", attr: "", attrDirect: false, jsxChild: false }, "\0");
  return out;
}

// ───────────────────────────── filtering ─────────────────────────────

const HAS_LETTER = /[A-Za-z]/;
/** A Tailwind class list: only class-shaped tokens, at least one utility. */
const TAILWIND = {
  test(s) {
    const tokens = s.trim().split(/\s+/);
    if (!tokens.every((t) => /^!?[a-z0-9:[\]/.%#()_-]+$/.test(t))) return false;
    return tokens.some((t) => /^(?:[a-z-]+:)*-?(text|bg|border|p[xytblr]?|m[xytblr]?|flex|grid|rounded|gap|w|h|min-[wh]|max-[wh]|space-[xy]|font|items|justify|opacity|shadow|ring|transition|animate|overflow|cursor|tracking|leading|whitespace|divide|z|top|left|right|bottom|inset|col|row|duration|ease|shrink|grow|order|fill|stroke|decoration|outline|select|pointer-events|backdrop|scale|rotate|translate-[xy]|object|align|line-clamp|break|dp)-[a-z0-9[\]/.%#()_-]+$/.test(t))
      || tokens.every((t) => /^(?:[a-z-]+:)*(flex|grid|block|hidden|inline|absolute|relative|fixed|sticky|truncate|uppercase|lowercase|capitalize|italic|underline|border|rounded|shadow|transition|group|peer|contents|static|visible|invisible|antialiased|grow|shrink|ring|outline|container|prose)$/.test(t));
  },
};

/** Built-in reasons to drop a literal that reached the candidate stage. */
function autoSkip(r) {
  const s = r.text.trim();
  if (!s) return "empty";
  if (!HAS_LETTER.test(s)) return "no letters";
  if (r.skipTag) return `inside <${r.skipTag}>`;
  if (/^(https?:|wss?:|mailto:|data:|\/|\.\/|\.\.\/|~\/|#[0-9a-fA-F]{3,8}$)/.test(s)) return "URL / path / colour";
  if (/^[MmLlHhVvCcSsQqTtAaZz0-9\s.,-]+$/.test(s) && /\d/.test(s)) return "SVG path";
  if (/^[\w.+-]+\/[\w.+-]+$/.test(s) && !/\s/.test(s) && /^(application|text|image|audio|video|font|multipart)\//.test(s)) return "MIME type";
  const strong = r.kind === "text" || r.kind === "attr" || r.kind === "field";
  if (r.kind !== "text" && TAILWIND.test(s)) return "class list";
  if (!strong) {
    if (/^[a-z0-9_.:/@%*+=&?#-]+$/.test(s)) {
      // lower-case identifier; only a ternary branch rendered in JSX is text
      const branch = r.kind === "expr" && ["?", ":", "||", "??", "&&"].includes(r.prev);
      if (!(branch && /^[a-z]{2,}$/.test(s))) return "identifier";
    }
    if (/^[A-Z0-9_]+$/.test(s) && r.kind !== "expr") return "constant";
    if (/^[A-Za-z]+(-[A-Za-z0-9]+)+$/.test(s) && r.kind !== "expr") return "header / token";
    if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(s)) return "camelCase identifier";
    if (r.kind === "code" || r.kind === "prop") {
      const words = s.split(/\s+/);
      const sentence = words.length > 1 && (/^[A-Z]/.test(s) || /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(s));
      const capWord = /^[A-Z][a-z]+[a-z.!?…:]*$/.test(s);
      if (!sentence && !capWord) return "not prose";
      if (sentence && /^[a-z]/.test(s) && !/[.!?…]$/.test(s) && !words.every((w) => /^[A-Za-z'’]+[,:]?$/.test(w))
        && !(words.length >= 3 && !/[=;{}|<>$\\]|--|\//.test(s))) return "not prose";
      if (/^(SELECT|INSERT|UPDATE|DELETE FROM|CREATE|DROP|ALTER|GRANT)\b/.test(s)) return "SQL";
      if (/[{};]\s*$/.test(s) || /^\s*[<{[]/.test(s)) return "code";
    }
  }
  return "";
}

function tplAutoSkip(r) {
  const fixed = r.statics.join("");
  if (!/[A-Za-z]{2,}/.test(fixed)) return "no fixed words";
  if (r.skipTag) return `inside <${r.skipTag}>`;
  if (/^(https?:|wss?:|\/|\.\/|\?|&|#)/.test(r.statics[0]) && !/\s/.test(r.statics[0].trim())) return "URL / path";
  if (!r.strong) {
    if (TAILWIND.test(fixed)) return "class list";
    if (!/\s/.test(fixed.trim())) return "identifier";
    if (!/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(fixed) && !/^[A-Z][a-z]+/.test(fixed.trim()) && !/(^|\s)[a-z]{3,}(\s|$)/.test(fixed)) return "not prose";
    if (/^[a-z]/.test(fixed.trim()) && /[=;{}|&<>$]/.test(fixed)) return "command / code";
  }
  return "";
}

// ───────────────────────────── dictionary ─────────────────────────────

async function loadDictionary() {
  const file = join(I18N, "zh-CN.ts");
  if (!existsSync(file)) return { exact: {}, patterns: [] };
  try {
    return await import(pathToFileURL(file).href);
  } catch {
    // Node without built-in type stripping: the file only carries two type
    // annotations, drop them and import the rest as plain JavaScript.
    const js = readFileSync(file, "utf8")
      .replace(/export const exact\s*:[^=]+=/, "export const exact =")
      .replace(/export const patterns\s*:[^=]+=/, "export const patterns =");
    return await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
  }
}

async function loadRuntime() {
  const file = join(I18N, "runtime.ts");
  if (!existsSync(file)) return null;
  try {
    return await import(pathToFileURL(file).href);
  } catch {
    return null;
  }
}

async function loadSkip() {
  const file = join(HERE, "skip.mjs");
  if (!existsSync(file)) return { skipExact: {}, skipRules: [] };
  return await import(pathToFileURL(file).href);
}

const GENERIC_SAMPLES = ["7", "1", "foo", "example.com", "12.5", "nginx-web_1", "Foo bar"];

function* fills(alts, k = 0, acc = []) {
  if (k === alts.length) { yield acc.slice(); return; }
  for (const v of alts[k]) { acc.push(v); yield* fills(alts, k + 1, acc); acc.pop(); }
}

// ───────────────────────────── main ─────────────────────────────

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const k = args.indexOf(f); return k >= 0 ? args[k + 1] : ""; };

const files = [];
for (const [dir, re] of SOURCES) {
  const abs = join(SRC, dir);
  if (!existsSync(abs)) continue;
  for (const f of readdirSync(abs).sort()) if (re.test(f) && !/\.test\./.test(f)) files.push(join(abs, f));
}
files.splice(files.findIndex((f) => /[\\/]components[\\/]/.test(f)), 0, ...SOURCE_FILES.map((f) => join(SRC, f)).filter((f) => existsSync(f)));

const { skipExact, skipRules } = await loadSkip();
const dict = await loadDictionary();
const runtime = await loadRuntime();
const translator = runtime && runtime.createTranslator ? runtime.createTranslator(dict.exact, dict.patterns) : null;
const translate = (s, mono) => {
  if (translator) return translator.translate(s, !!mono);
  const t = s.trim();
  return Object.prototype.hasOwnProperty.call(dict.exact, t) ? dict.exact[t] : null;
};

const manualSkip = (s) => {
  if (Object.prototype.hasOwnProperty.call(skipExact, s)) return skipExact[s] || "skip list";
  for (const [re, why] of skipRules) if (re.test(s)) return why;
  return "";
};

/** text -> { text, kind, refs: [file:line], files:Set, mono } */
const strings = new Map();
const templates = new Map();
const everything = new Set();
const dropped = new Map();
let rawCount = 0;

for (const f of files) {
  const rel = relative(SRC, f).replace(/\\/g, "/");
  const src = readFileSync(f, "utf8").replace(/\r\n/g, "\n");
  for (const r of scanFile(rel, src)) {
    rawCount++;
    if (r.kind === "tpl") {
      const why = r.skip || tplAutoSkip(r);
      if (why) continue;
      const key = r.text.replace(/\s+/g, " ").trim();
      let e = templates.get(key);
      if (!e) { e = { text: key, statics: r.statics, exprs: r.exprs, alts: r.alts, refs: [], files: new Set(), mono: true }; templates.set(key, e); }
      e.refs.push(`${rel}:${r.line}`);
      e.files.add(rel);
      e.mono = e.mono && r.mono;
      continue;
    }
    const key = r.text.replace(/[ \t\r\n]+/g, " ").trim();
    if (!key) continue;
    everything.add(key);
    const why = r.skip || autoSkip(r);
    if (why) { if (HAS_LETTER.test(key)) dropped.set(key, why); continue; }
    let e = strings.get(key);
    if (!e) { e = { text: key, kinds: new Set(), refs: [], files: new Set(), mono: true }; strings.set(key, e); }
    e.kinds.add(r.kind);
    e.refs.push(`${rel}:${r.line}`);
    e.files.add(rel);
    e.mono = e.mono && r.mono;
  }
}

const groupOf = (e) => e.refs[0].split(":")[0];
const report = { files: files.length, raw: rawCount, groups: {}, missing: [], skipped: [], translated: 0, stale: [], stalePatterns: [], tplMissing: [], tplSkipped: [], tplTranslated: 0, monoOnly: [] };
const bump = (g, k) => { (report.groups[g] ??= { candidates: 0, translated: 0, skipped: 0, missing: 0 })[k]++; };

for (const e of strings.values()) {
  const g = groupOf(e);
  bump(g, "candidates");
  const why = manualSkip(e.text);
  if (why) { bump(g, "skipped"); report.skipped.push({ text: e.text, why, ref: e.refs[0] }); continue; }
  const zh = translate(e.text, e.mono);
  if (zh !== null && zh !== undefined) { bump(g, "translated"); report.translated++; continue; }
  bump(g, "missing");
  report.missing.push({ text: e.text, ref: e.refs[0], kinds: [...e.kinds].join(","), mono: e.mono });
}

for (const e of templates.values()) {
  const g = groupOf(e);
  bump(g, "candidates");
  const why = manualSkip(e.text);
  if (why) { bump(g, "skipped"); report.tplSkipped.push({ text: e.text, why, ref: e.refs[0] }); continue; }
  // Placeholders with known literal values must all translate; free ones need
  // one sample that a pattern accepts.
  const fixedAlts = e.alts.map((a) => (a && a.length ? [...new Set(a)] : null));
  const freeIdx = fixedAlts.map((a, k) => (a ? -1 : k)).filter((k) => k >= 0);
  const build = (vals) => e.statics.map((s, k) => (k ? vals[k - 1] : "") + s).join("").replace(/\s+/g, " ").trim();
  let ok = true;
  let sample = "";
  outer: for (const fixed of fills(fixedAlts.map((a) => a ?? [null]))) {
    let hit = false;
    for (const g1 of GENERIC_SAMPLES) {
      for (const g2 of freeIdx.length > 1 ? GENERIC_SAMPLES : [g1]) {
        const vals = fixed.map((v, k) => (v !== null ? v : k === freeIdx[0] ? g1 : k === freeIdx[1] ? g2 : g1));
        const s = build(vals);
        if (!HAS_LETTER.test(s)) { hit = true; break; }
        const zh = translate(s, false);
        if (zh !== null && zh !== undefined) { hit = true; break; }
        sample = s;
      }
      if (hit) break;
    }
    if (!hit) { ok = false; break outer; }
  }
  if (ok) {
    bump(g, "translated");
    report.tplTranslated++;
    // Every use sits inside font-mono, where the runtime only takes exact
    // hits unless createRuntime({ monoPatterns: "numeric" }) is used.
    if (e.mono) report.monoOnly.push({ text: e.text, ref: e.refs[0], numeric: translator ? translator.translate(sample || build(e.alts.map((a) => (a && a.length ? a[0] : "7"))), "numeric") !== null : false });
    continue;
  }
  bump(g, "missing");
  report.tplMissing.push({ text: e.text, ref: e.refs[0], exprs: e.exprs, alts: e.alts, sample, mono: e.mono });
}

// Dictionary keys that no longer exist anywhere in the scanned sources.
const tplStatics = [...templates.values()];
for (const k of Object.keys(dict.exact ?? {})) {
  if (everything.has(k) || (k[0] === "~" && everything.has(k.slice(1)))) continue;
  // fragments of a template are legitimate keys as well
  if (tplStatics.some((t) => t.statics.some((s) => s.replace(/\s+/g, " ").trim() === k))) continue;
  report.stale.push(k);
}
if (flag("--stale-patterns")) {
  const samples = [];
  for (const e of templates.values()) {
    const alts = e.alts.map((a) => (a && a.length ? a : GENERIC_SAMPLES));
    let c = 0;
    for (const v of fills(alts)) { samples.push(e.statics.map((s, k) => (k ? v[k - 1] : "") + s).join("").replace(/\s+/g, " ").trim()); if (++c > 60) break; }
  }
  for (const s of everything) samples.push(s);
  for (const [re] of dict.patterns ?? []) if (!samples.some((s) => re.test(s))) report.stalePatterns.push(String(re));
}

const total = strings.size + templates.size;
const skippedN = report.skipped.length + report.tplSkipped.length;
const translatedN = report.translated + report.tplTranslated;
const missingN = report.missing.length + report.tplMissing.length;

if (opt("--json")) {
  writeFileSync(opt("--json"), JSON.stringify({
    strings: [...strings.values()].map((e) => ({ text: e.text, kinds: [...e.kinds], refs: e.refs.slice(0, 3), file: groupOf(e), mono: e.mono })),
    templates: [...templates.values()].map((e) => ({ text: e.text, statics: e.statics, exprs: e.exprs, alts: e.alts, refs: e.refs.slice(0, 3), file: groupOf(e), mono: e.mono })),
    dropped: [...dropped].map(([text, why]) => ({ text, why })),
    report,
  }, null, 1) + "\n");
}

const pad = (s, w) => String(s).padEnd(w);
const padL = (s, w) => String(s).padStart(w);
if (!flag("--missing")) {
  console.log(`files scanned       ${files.length}`);
  console.log(`literals looked at  ${rawCount}`);
  console.log(`candidates          ${total}  (${strings.size} strings, ${templates.size} templates)`);
  console.log(`translated          ${translatedN}`);
  console.log(`skipped on purpose  ${skippedN}`);
  console.log(`missing             ${missingN}`);
  console.log(`stale dictionary    ${report.stale.length}`);
  if (report.monoOnly.length) console.log(`font-mono templates ${report.monoOnly.length}  (rule exists; stays English unless monoPatterns is "numeric": ${report.monoOnly.filter((m) => m.numeric).length} of them would then translate; list with --mono)`);
  console.log("");
  console.log(pad("source file", 40) + padL("cand", 6) + padL("done", 6) + padL("skip", 6) + padL("miss", 6));
  for (const g of Object.keys(report.groups).sort()) {
    const v = report.groups[g];
    console.log(pad(g, 40) + padL(v.candidates, 6) + padL(v.translated, 6) + padL(v.skipped, 6) + padL(v.missing, 6));
  }
}
if (missingN && !flag("--quiet")) {
  console.log("\n── missing strings ──");
  for (const m of report.missing) console.log(`${m.ref}\t${JSON.stringify(m.text)}${m.mono ? "\t[font-mono: exact only]" : ""}`);
  if (report.tplMissing.length) console.log("\n── missing templates (need a pattern rule) ──");
  for (const m of report.tplMissing) console.log(`${m.ref}\t${JSON.stringify(m.text)}\t e.g. ${JSON.stringify(m.sample)}`);
}
if (report.stale.length && !flag("--missing") && !flag("--quiet")) {
  console.log("\n── dictionary keys no longer found in the sources ──");
  for (const k of report.stale) console.log(JSON.stringify(k));
}
if (flag("--mono")) {
  console.log("\n── templates used only inside font-mono ──");
  for (const m of report.monoOnly) console.log(`${m.ref}\t${JSON.stringify(m.text)}\t${m.numeric ? "numeric rule" : "free-text rule"}`);
}
if (report.stalePatterns.length) {
  console.log("\n── patterns matching no extracted string (check by hand) ──");
  for (const k of report.stalePatterns) console.log(k);
}
if (flag("--strict") && missingN) process.exit(1);
