// Runtime translator for the upstream (English-only) UI.
//
// It never touches the upstream sources. A MutationObserver watches the
// rendered DOM and rewrites text nodes and a few attributes in place:
//
//   - only `nodeValue` and `setAttribute` are ever assigned; no node is added,
//     removed, wrapped or re-parented, so React's reconciliation keeps working
//     on exactly the nodes it created;
//   - when React later writes new English text, the observer sees the change
//     and translates again;
//   - the originals are kept in WeakMaps, so switching back to English is a
//     walk that puts them back, without a reload.
//
// This file has NO imports and touches no DOM global at module scope. That is
// deliberate: tools/selftest.mjs and tools/extract.mjs load it directly in
// Node (type stripping), with a tiny fake DOM where one is needed.

export type Exact = Record<string, string>;
export type Patterns = Array<[RegExp, string]>;

export interface Translator {
  /**
   * Translate one string. Returns null when there is nothing to translate.
   * `exactOnly` disables the pattern rules (used inside `font-mono`); the
   * value "numeric" still allows rules whose captures are all digits, which
   * cannot swallow a domain, a path or a command.
   * `inline` prefers a "~key" entry: the wording for a fragment that sits
   * between other nodes of the same sentence.
   */
  translate(text: string, exactOnly?: boolean | "numeric", inline?: boolean): string | null;
  /** Number of pattern rules tried for the last uncached lookup (for tests). */
  lastTried(): number;
}

const HAS_ASCII_LETTER = /[A-Za-z]/;
/** Longer strings are data (logs, dumps); they never go through the patterns. */
const MAX_PATTERN_INPUT = 600;
const CACHE_LIMIT = 4000;

type Part = string | { group: number; translate: boolean };

function compileTemplate(tpl: string): Part[] {
  const parts: Part[] = [];
  const re = /\$(T?)([1-9])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tpl))) {
    if (m.index > last) parts.push(tpl.slice(last, m.index));
    parts.push({ group: Number(m[2]), translate: m[1] === "T" });
    last = m.index + m[0].length;
  }
  if (last < tpl.length) parts.push(tpl.slice(last));
  return parts;
}

/**
 * What a pattern needs before it is worth running: either the first word of
 * the text (`head`), or a literal substring (`lit`). Derived from the regex
 * source, so a rule never has to declare it.
 */
function analyse(re: RegExp): { head: string; lit: string } {
  const none = { head: "", lit: "" };
  if (re.flags.includes("i")) return none;
  const src = re.source;
  const runs: string[] = [];
  let cur = "";
  let depth = 0;
  let inClass = false;
  let headRun = -1;
  const end = (dropLast: boolean) => {
    if (dropLast) cur = cur.slice(0, -1);
    if (cur) runs.push(cur);
    cur = "";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inClass) {
      if (c === "\\") i++;
      else if (c === "]") inClass = false;
      continue;
    }
    if (c === "\\") {
      const n = src[i + 1] ?? "";
      i++;
      if (/[A-Za-z0-9]/.test(n)) { if (depth === 0) end(false); continue; }
      if (depth === 0) cur += n;
      continue;
    }
    if (c === "[") { if (depth === 0) end(false); inClass = true; continue; }
    if (c === "(") { if (depth === 0) end(false); depth++; continue; }
    if (c === ")") { depth--; continue; }
    if (depth > 0) continue;
    if (c === "|") return none;
    if (c === "^") { if (i === 0) headRun = runs.length; continue; }
    if (c === "$" || c === ".") { end(false); continue; }
    if (c === "?" || c === "*" || c === "+" || c === "{") {
      // a quantifier makes the previous literal character optional
      end(src[i - 1] !== ")" && src[i - 1] !== "]");
      if (c === "{") while (i < src.length && src[i] !== "}") i++;
      continue;
    }
    cur += c;
  }
  end(false);
  let head = "";
  if (headRun === 0 && runs.length && src[1] !== "(" && src[1] !== "[" && src[1] !== "\\" && src[1] !== ".") {
    const first = runs[0];
    const sp = first.indexOf(" ");
    if (sp > 0 && src.startsWith("^" + first.slice(0, 1))) head = first.slice(0, sp);
  }
  let lit = "";
  for (const r of runs) if (r.length > lit.length) lit = r;
  return { head, lit: lit.length >= 2 ? lit : "" };
}

/** True when every capture of the rule can only ever hold a number. */
function numericOnly(re: RegExp): boolean {
  const src = re.source.replace(/\\./g, (m) => (m === "\\d" ? "D" : "_"));
  if (/[.]/.test(src.replace(/\[[^\]]*\]/g, "_"))) return false;
  const groups = src.match(/\((?!\?)[^)]*\)/g) ?? [];
  return groups.every((gr) => /^\(D[D_+*?{}\d,[\]]*\)$/.test(gr.replace(/\[[^\]]*\]/g, "_")));
}

export function createTranslator(exact: Exact, patterns: Patterns): Translator {
  const map = new Map<string, string>();
  for (const k of Object.keys(exact)) map.set(k, exact[k]);

  const compiled = patterns.map(([re, tpl]) => ({ re, parts: compileTemplate(tpl), numeric: numericOnly(re) }));
  const byHead = new Map<string, number[]>();
  const floating: Array<{ i: number; lit: string }> = [];
  compiled.forEach((p, i) => {
    const a = analyse(p.re);
    if (a.head) {
      const list = byHead.get(a.head);
      if (list) list.push(i);
      else byHead.set(a.head, [i]);
    } else {
      floating.push({ i, lit: a.lit });
    }
  });

  const cache = new Map<string, string | null>();
  const numericCache = new Map<string, string | null>();
  let tried = 0;
  let numericMode = false;

  function run(i: number, core: string, depth: number): string | null {
    const p = compiled[i];
    if (numericMode && !p.numeric) return null;
    tried++;
    const m = p.re.exec(core);
    if (!m) return null;
    let out = "";
    for (const part of p.parts) {
      if (typeof part === "string") { out += part; continue; }
      const g = m[part.group] ?? "";
      if (part.translate && g) {
        const hit = map.get(g.trim());
        out += hit !== undefined ? hit : depth < 2 ? byPattern(g, depth + 1) ?? g : g;
      } else {
        out += g;
      }
    }
    return out;
  }

  function byPattern(core: string, depth: number): string | null {
    if (core.length > MAX_PATTERN_INPUT) return null;
    const sp = core.indexOf(" ");
    const heads = sp > 0 ? byHead.get(core.slice(0, sp)) : undefined;
    // Both lists are in rule order; merge them so the first rule still wins.
    let a = 0;
    let b = 0;
    const na = heads ? heads.length : 0;
    const nb = floating.length;
    while (a < na || b < nb) {
      let i: number;
      if (b >= nb || (a < na && heads![a] < floating[b].i)) {
        i = heads![a++];
      } else {
        const f = floating[b++];
        if (f.lit && !core.includes(f.lit)) continue;
        i = f.i;
      }
      const out = run(i, core, depth);
      if (out !== null) return out;
    }
    return null;
  }

  function translate(text: string, exactOnly?: boolean | "numeric", inline?: boolean): string | null {
    if (!text || !HAS_ASCII_LETTER.test(text)) return null;
    let s = 0;
    let e = text.length;
    while (s < e && text.charCodeAt(s) <= 32) s++;
    while (e > s && text.charCodeAt(e - 1) <= 32) e--;
    let core = s === 0 && e === text.length ? text : text.slice(s, e);
    if (!core) return null;

    let hit: string | undefined;
    if (inline) hit = map.get("~" + core);
    if (hit === undefined) hit = map.get(core);
    if (hit === undefined && /\s\s|[\n\t\u00a0]/.test(core)) {
      // JSX collapses line breaks; a literal can still carry them
      core = core.replace(/\s+/g, " ");
      hit = map.get(core);
    }
    let out: string | null = hit === undefined ? null : hit;
    if (out === null) {
      if (exactOnly === true) return null;
      const memo = exactOnly === "numeric" ? numericCache : cache;
      const cached = memo.get(core);
      if (cached !== undefined) {
        out = cached;
      } else {
        tried = 0;
        numericMode = exactOnly === "numeric";
        out = byPattern(core, 0);
        numericMode = false;
        if (memo.size >= CACHE_LIMIT) memo.clear();
        memo.set(core, out);
      }
      if (out === null) return null;
    }
    if (out === core) return null;
    return text.slice(0, s) + out + text.slice(e);
  }

  return { translate, lastTried: () => tried };
}

// ───────────────────────── what may be touched ─────────────────────────

/** Bits returned by `verdict`. */
export const MONO = 1;
export const SKIP_CHILDREN = 2;
export const SKIP_SELF = 4;

const NO_TEXT_TAGS: Record<string, 1> = {
  pre: 1, code: 1, kbd: 1, samp: 1, textarea: 1, input: 1, script: 1, style: 1,
  noscript: 1, text: 1, tspan: 1, textpath: 1, template: 1, iframe: 1,
};
/** Own attributes (placeholder, title, …) are still translated on these. */
const ATTRS_STILL_OK: Record<string, 1> = { textarea: 1, input: 1, kbd: 1, samp: 1 };

/**
 * Decide, from an element alone, whether the translator may enter it.
 * Pure: takes the tag name, the class attribute and an attribute probe.
 */
export function verdict(tag: string, cls: string | null, attr: (name: string) => string | null): number {
  let v = 0;
  const t = tag.toLowerCase();
  if (NO_TEXT_TAGS[t]) v |= ATTRS_STILL_OK[t] ? SKIP_CHILDREN : SKIP_CHILDREN | SKIP_SELF;
  if (attr("data-no-i18n") !== null || attr("data-i18n-skip") !== null) v |= SKIP_CHILDREN | SKIP_SELF;
  const ce = attr("contenteditable");
  if (ce !== null && ce !== "false") v |= SKIP_CHILDREN | SKIP_SELF;
  if (cls) {
    if (cls.indexOf("xterm") >= 0 && /(^|\s)xterm(-[\w-]+)?(\s|$)/.test(cls)) v |= SKIP_CHILDREN | SKIP_SELF;
    if (cls.indexOf("font-mono") >= 0 && /(^|\s)font-mono(\s|$)/.test(cls)) v |= MONO;
  }
  return v;
}

// ───────────────────────────── DOM runtime ─────────────────────────────

export const TRANSLATED_ATTRS = ["placeholder", "title", "aria-label", "alt"];
/** Written instead of an empty translation, so our own write stays recognisable. */
const EMPTY = "\u200b";
const PIN = "data-i18n-pin";

interface Saved { src: string; out: string }

interface MiniNode {
  nodeType: number;
  nodeValue: string | null;
  parentNode: MiniNode | null;
  childNodes: ArrayLike<MiniNode>;
  previousSibling: MiniNode | null;
}
interface MiniElement extends MiniNode {
  tagName: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
}
interface MiniRecord {
  type: string;
  target: MiniNode;
  addedNodes: ArrayLike<MiniNode>;
  attributeName: string | null;
}
interface MiniObserver {
  observe(target: unknown, options: unknown): void;
  disconnect(): void;
  takeRecords(): MiniRecord[];
}

export interface Runtime {
  /** Start (or switch) translating with this dictionary. */
  enable(translator: Translator): void;
  /** Put every original string back and stop observing. */
  disable(): void;
  isActive(): boolean;
  /** Translate a string on demand; returns the input when there is no entry. */
  t(text: string): string;
  /** Run the pending batch now (the observer normally does it once per frame). */
  flush(): void;
}

export interface RuntimeOptions {
  /**
   * What the pattern rules may do inside `font-mono`.
   * "none" (default): nothing, only exact dictionary hits are translated there.
   * "numeric": rules whose captures are all digits ("3 registered") also apply.
   */
  monoPatterns?: "none" | "numeric";
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const monoMode: true | "numeric" = options.monoPatterns === "numeric" ? "numeric" : true;
  const g = globalThis as unknown as {
    document?: { body: MiniElement | null; head: MiniElement | null };
    MutationObserver?: new (cb: (records: MiniRecord[]) => void) => MiniObserver;
    requestAnimationFrame?: (cb: () => void) => number;
    setTimeout: (cb: () => void, ms: number) => unknown;
  };

  let tr: Translator | null = null;
  let bodyObserver: MiniObserver | null = null;
  let headObserver: MiniObserver | null = null;
  let scheduled = false;
  const texts = new WeakMap<object, Saved>();
  const attrs = new WeakMap<object, Record<string, Saved>>();
  let pendingNodes = new Set<MiniNode>();
  let pendingAttrs: Array<[MiniElement, string]> = [];

  const elVerdict = (el: MiniElement) =>
    verdict(el.tagName, el.getAttribute("class"), (n) => el.getAttribute(n));

  /**
   * What the descendants of `el` inherit: MONO from any ancestor, and a full
   * skip as soon as one ancestor closes its subtree.
   */
  function inherited(el: MiniNode | null): number {
    let v = 0;
    for (let n = el; n && n.nodeType === 1; n = n.parentNode) {
      v |= elVerdict(n as MiniElement);
      if (v & SKIP_CHILDREN) return v | SKIP_SELF;
    }
    return v & MONO;
  }

  function optionText(opt: MiniElement): string {
    let s = "";
    const kids = opt.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k.nodeType !== 3) continue;
      const st = texts.get(k);
      s += st && st.out === k.nodeValue ? st.src : k.nodeValue ?? "";
    }
    return s.replace(/\s+/g, " ").trim();
  }

  /**
   * An <option> without a `value` attribute submits its text. Pin the
   * original text as the value before the label is translated, so forms and
   * `onChange` handlers keep seeing what upstream expects.
   */
  function pinOption(node: MiniNode): void {
    const p = node.parentNode as MiniElement | null;
    if (!p || p.nodeType !== 1 || p.tagName !== "OPTION") return;
    if (p.hasAttribute("value") && !p.hasAttribute(PIN)) return;
    p.setAttribute("value", optionText(p));
    p.setAttribute(PIN, "");
  }

  function text(node: MiniNode, mono: boolean): void {
    const v = node.nodeValue;
    if (v === null) return;
    const st = texts.get(node);
    if (st && st.out === v) return; // our own write, or nothing changed
    if (!tr || !v || !HAS_ASCII_LETTER.test(v)) {
      if (st) { texts.delete(node); pinOption(node); }
      return;
    }
    const parent = node.parentNode;
    let out: string | null = null;
    if (v === "s" || v === "es") {
      // `{n} site{n === 1 ? "" : "s"}` renders the plural suffix as its own
      // text node. Drop it when the word before it was translated; leave a
      // unit ("5" + "s") alone.
      const prev = node.previousSibling;
      const ps = prev && prev.nodeType === 3 ? texts.get(prev) : undefined;
      if (ps && /[A-Za-z]$/.test(ps.src)) out = "";
    } else {
      out = tr.translate(v, mono ? monoMode : false, !!parent && parent.childNodes.length > 1);
    }
    if (out === null) {
      if (st) { texts.delete(node); pinOption(node); }
      return;
    }
    if (!/\S/.test(out)) out += EMPTY;
    texts.set(node, { src: v, out });
    pinOption(node);
    node.nodeValue = out;
  }

  function attribute(el: MiniElement, name: string, mono: boolean): void {
    const v = el.getAttribute(name);
    if (v === null) return;
    let saved = attrs.get(el);
    const st = saved ? saved[name] : undefined;
    if (st && st.out === v) return;
    const out = tr ? tr.translate(v, mono ? monoMode : false) : null;
    if (out === null) {
      if (st && saved) delete saved[name];
      return;
    }
    if (!saved) { saved = {}; attrs.set(el, saved); }
    saved[name] = { src: v, out };
    el.setAttribute(name, out);
  }

  /** Translate a subtree, carrying the inherited bits down: O(1) per node. */
  function walk(root: MiniNode, inherited: number): void {
    if (inherited & SKIP_CHILDREN) return;
    if (root.nodeType === 3) {
      text(root, !!(inherited & MONO));
      return;
    }
    if (root.nodeType !== 1) return;
    const stack: Array<[MiniElement, number]> = [[root as MiniElement, inherited & MONO]];
    while (stack.length) {
      const [el, inh] = stack.pop()!;
      const v = inh | elVerdict(el);
      if (!(v & SKIP_SELF)) {
        for (let i = 0; i < TRANSLATED_ATTRS.length; i++) attribute(el, TRANSLATED_ATTRS[i], !!(v & MONO));
      }
      if (v & SKIP_CHILDREN) continue;
      const kids = el.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (k.nodeType === 3) text(k, !!(v & MONO));
        else if (k.nodeType === 1) stack.push([k as MiniElement, v & MONO]);
      }
    }
  }

  function restore(root: MiniNode | null): void {
    if (!root) return;
    const stack: MiniNode[] = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (n.nodeType === 3) {
        const st = texts.get(n);
        if (st) {
          if (n.nodeValue === st.out) n.nodeValue = st.src;
          texts.delete(n);
        }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const el = n as MiniElement;
      const saved = attrs.get(el);
      if (saved) {
        for (const name of Object.keys(saved)) {
          if (el.getAttribute(name) === saved[name].out) el.setAttribute(name, saved[name].src);
        }
        attrs.delete(el);
      }
      if (el.tagName === "OPTION" && el.hasAttribute(PIN)) {
        el.removeAttribute("value");
        el.removeAttribute(PIN);
      }
      const kids = el.childNodes;
      for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
  }

  function collect(records: MiniRecord[]): void {
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r.type === "childList") {
        const added = r.addedNodes;
        for (let k = 0; k < added.length; k++) pendingNodes.add(added[k]);
      } else if (r.type === "characterData") {
        // our own write: the node already holds what we put there
        const st = texts.get(r.target);
        if (st && st.out === r.target.nodeValue) continue;
        pendingNodes.add(r.target);
      } else if (r.type === "attributes" && r.attributeName) {
        const el = r.target as MiniElement;
        const saved = attrs.get(el);
        const st = saved ? saved[r.attributeName] : undefined;
        if (st && st.out === el.getAttribute(r.attributeName)) continue;
        pendingAttrs.push([el, r.attributeName]);
      }
    }
  }

  function drain(): void {
    const nodes = pendingNodes;
    const list = pendingAttrs;
    pendingNodes = new Set();
    pendingAttrs = [];
    nodes.forEach((n) => {
      const parent = n.parentNode as MiniElement | null;
      if (!parent) return; // removed again before the frame
      walk(n, inherited(parent));
    });
    for (let i = 0; i < list.length; i++) {
      const [el, name] = list[i];
      const own = elVerdict(el);
      const inh = inherited(el.parentNode);
      if (own & SKIP_SELF || inh & SKIP_CHILDREN) continue;
      attribute(el, name, !!((own | inh) & MONO));
    }
  }

  function flush(): void {
    scheduled = false;
    if (!tr) { pendingNodes = new Set(); pendingAttrs = []; return; }
    // Our own writes come back as records. They are recognised by value (the
    // node already holds what we wrote) and dropped in collect(); pulling the
    // queue here keeps them from scheduling another frame.
    for (let round = 0; round < 4; round++) {
      if (bodyObserver) collect(bodyObserver.takeRecords());
      if (headObserver && headObserver.takeRecords().length) queueTitle();
      if (pendingNodes.size === 0 && pendingAttrs.length === 0) break;
      drain();
    }
  }

  function schedule(): void {
    if (scheduled) return;
    scheduled = true;
    if (g.requestAnimationFrame) g.requestAnimationFrame(flush);
    else g.setTimeout(flush, 16);
  }

  function queueTitle(): void {
    const title = g.document ? findTitle(g.document.head) : null;
    if (!title) return;
    // skip when the only change is our own write to the title text
    const kids = title.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const st = texts.get(kids[i]);
      if (!st || st.out !== kids[i].nodeValue) { pendingNodes.add(title); return; }
    }
  }

  const onRecords = (records: MiniRecord[]) => {
    collect(records);
    if (pendingNodes.size || pendingAttrs.length) schedule();
  };

  function enable(translator: Translator): void {
    const doc = g.document;
    if (!doc || !doc.body) return;
    if (tr) disable();
    tr = translator;
    walk(doc.body, 0);
    const title = findTitle(doc.head);
    if (title) walk(title, 0);
    if (g.MutationObserver) {
      bodyObserver = new g.MutationObserver(onRecords);
      bodyObserver.observe(doc.body, {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: TRANSLATED_ATTRS,
      });
      if (doc.head) {
        // document.title: the <title> text node is translated like any other
        headObserver = new g.MutationObserver(() => {
          queueTitle();
          if (pendingNodes.size) schedule();
        });
        headObserver.observe(doc.head, { subtree: true, childList: true, characterData: true });
      }
    }
  }

  function findTitle(head: MiniElement | null): MiniElement | null {
    if (!head) return null;
    const kids = head.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i] as MiniElement;
      if (k.nodeType === 1 && k.tagName === "TITLE") return k;
    }
    return null;
  }

  function disable(): void {
    const doc = g.document;
    if (bodyObserver) { bodyObserver.disconnect(); bodyObserver = null; }
    if (headObserver) { headObserver.disconnect(); headObserver = null; }
    pendingNodes = new Set();
    pendingAttrs = [];
    tr = null;
    if (doc) {
      restore(doc.body);
      restore(findTitle(doc.head));
    }
  }

  return {
    enable,
    disable,
    isActive: () => tr !== null,
    t: (s: string) => (tr ? tr.translate(s) ?? s : s),
    flush,
  };
}
