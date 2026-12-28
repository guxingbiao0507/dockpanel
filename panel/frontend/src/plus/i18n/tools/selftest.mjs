// Self-test of the translator's pure logic and of the DOM runtime against a
// minimal fake DOM. No dependencies, no browser:
//
//   node src/plus/i18n/tools/selftest.mjs
//
// Needs Node >= 22.18 (it imports the .ts sources directly; types are stripped).
// Exit code 1 when a check fails.

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const load = (f) => import(pathToFileURL(join(here, "..", f)).href);

// ───────────────────────────── fake DOM ─────────────────────────────

const observers = new Set();
let writes = 0; // every nodeValue / setAttribute assignment made by anyone
let structural = 0; // every node insertion or removal

function notify(target, record) {
  for (const o of observers) {
    for (const [root, opts] of o.roots) {
      let n = target;
      while (n && n !== root) n = n.parentNode;
      if (!n) continue;
      if (record.type === "attributes" && opts.attributeFilter && !opts.attributeFilter.includes(record.attributeName)) continue;
      if (record.type === "characterData" && !opts.characterData) continue;
      o.queue.push(record);
      break;
    }
  }
}

class FakeNode {
  parentNode = null;
  childNodes = [];
  get previousSibling() {
    const p = this.parentNode;
    if (!p) return null;
    const i = p.childNodes.indexOf(this);
    return i > 0 ? p.childNodes[i - 1] : null;
  }
}
class Text extends FakeNode {
  nodeType = 3;
  #v;
  constructor(v) { super(); this.#v = v; }
  get nodeValue() { return this.#v; }
  set nodeValue(v) {
    writes++;
    this.#v = String(v);
    notify(this, { type: "characterData", target: this, addedNodes: [], attributeName: null });
  }
}
class Element extends FakeNode {
  nodeType = 1;
  nodeValue = null;
  attrs = new Map();
  constructor(tag, attrs = {}, kids = []) {
    super();
    // HTML elements report upper-case tag names, SVG ones keep their case
    this.tagName = /^(svg|text|tspan|path)$/.test(tag) ? tag : tag.toUpperCase();
    for (const k of Object.keys(attrs)) this.attrs.set(k, String(attrs[k]));
    for (const k of kids) this.append(k);
  }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  hasAttribute(n) { return this.attrs.has(n); }
  setAttribute(n, v) {
    writes++;
    this.attrs.set(n, String(v));
    notify(this, { type: "attributes", target: this, addedNodes: [], attributeName: n });
  }
  removeAttribute(n) { this.attrs.delete(n); }
  append(kid) {
    if (typeof kid === "string") kid = new Text(kid);
    structural++;
    kid.parentNode = this;
    this.childNodes.push(kid);
    notify(this, { type: "childList", target: this, addedNodes: [kid], attributeName: null });
    return kid;
  }
  remove(kid) {
    structural++;
    this.childNodes.splice(this.childNodes.indexOf(kid), 1);
    kid.parentNode = null;
  }
  get text() {
    return this.childNodes.map((k) => (k.nodeType === 3 ? k.nodeValue : k.text)).join("");
  }
}
const h = (tag, attrs, ...kids) => new Element(tag, attrs ?? {}, kids);

class FakeObserver {
  roots = [];
  queue = [];
  constructor(cb) { this.cb = cb; }
  observe(root, opts) { this.roots.push([root, opts]); observers.add(this); }
  disconnect() { observers.delete(this); this.roots = []; this.queue = []; }
  takeRecords() { const q = this.queue; this.queue = []; return q; }
}
/** What the browser does at the end of a task: hand queued records over. */
function deliver() {
  for (const o of [...observers]) {
    const q = o.takeRecords();
    if (q.length) o.cb(q);
  }
}
const frames = [];
let framesRequested = 0;
/** Run one animation frame. */
function frame() {
  deliver();
  const f = frames.splice(0);
  for (const cb of f) cb();
  return f.length;
}

const head = h("head", null, h("title", null, "DockPanel"));
const body = h("body");
globalThis.document = { head, body };
globalThis.MutationObserver = FakeObserver;
globalThis.requestAnimationFrame = (cb) => { framesRequested++; frames.push(cb); return frames.length; };

// ───────────────────────────── harness ─────────────────────────────

let passed = 0;
let failed = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
}
const section = (s) => console.log(`\n# ${s}`);

const { createTranslator, createRuntime, verdict, MONO, SKIP_CHILDREN, SKIP_SELF } = await load("runtime.ts");

// A small fixed dictionary: the tests must not depend on the real one.
const exact = {
  "Save": "保存",
  "Sites": "站点",
  "Cron Jobs": "计划任务",
  "Search sites...": "搜索站点...",
  "Close": "关闭",
  "Logo": "标志",
  "sites": "个站点",
  "site": "个站点",
  "running": "运行中",
  "stopped": "已停止",
  "restart": "重启",
  "English": "英语",
  "No": "否",
  "~No": "没有",
  "file is in": "文件位于",
  "Dashboard": "概览",
  "Delete this site?": "确定删除此站点？",
  "First line second line": "第一行第二行",
};
const patterns = [
  [/^(\d+) sites on (.+)$/, "$2 上有 $1 个站点"],
  [/^Status: (.+)$/, "状态：$T1"],
  [/^Could not (start|stop|restart) the app$/, "无法$T1应用"],
  [/^Backup of (.+) failed$/, "$1 的备份失败"],
  [/^Backup of (.+) failed: (.+)$/, "$1 的备份失败：$2"],
  [/^(\d+) alert(?:|s) firing$/, "$1 条告警触发中"],
  [/^(.+) deployed$/, "$1 已部署"],
  [/^(\d+)m ago$/, "$1 分钟前"],
];
const tr = createTranslator(exact, patterns);

section("exact lookups and whitespace");
eq("exact hit", tr.translate("Save"), "保存");
eq("leading/trailing whitespace is re-attached", tr.translate("  Save\n "), "  保存\n ");
eq("inner line breaks collapse for the lookup", tr.translate("First line\n      second line"), "第一行第二行");
eq("no entry -> null", tr.translate("Something else"), null);
eq("no ASCII letter -> null (early exit)", tr.translate("12:30 · 45%"), null);
eq("already Chinese -> null", tr.translate("保存"), null);
eq("empty string -> null", tr.translate(""), null);
eq("lookup is case-sensitive", tr.translate("save"), null);

section("pattern rules");
eq("captures are reordered", tr.translate("3 sites on web-01"), "web-01 上有 3 个站点");
eq("$T translates the capture through the dictionary", tr.translate("Status: running"), "状态：运行中");
eq("$T falls back to the raw capture", tr.translate("Status: degraded"), "状态：degraded");
eq("literal alternation + $T", tr.translate("Could not restart the app"), "无法重启应用");
eq("alternation does not match other verbs", tr.translate("Could not delete the app"), null);
eq("anchored: no partial match", tr.translate("The Backup of db failed"), null);
eq("first matching rule wins", tr.translate("Backup of db failed: disk full"), "db 的备份失败：disk full");
eq("plural alternative, singular", tr.translate("1 alert firing"), "1 条告警触发中");
eq("plural alternative, plural", tr.translate("12 alerts firing"), "12 条告警触发中");
eq("whitespace survives a pattern", tr.translate(" 5m ago "), " 5 分钟前 ");
eq("rule starting with a capture", tr.translate("blog.example.com deployed"), "blog.example.com 已部署");
eq("exactOnly refuses patterns", tr.translate("3 sites on web-01", true), null);
eq("exactOnly still takes exact hits", tr.translate("Cron Jobs", true), "计划任务");
eq("numeric mode takes digit-only rules", tr.translate("5m ago", "numeric"), "5 分钟前");
eq("numeric mode refuses free-text rules", tr.translate("blog.example.com deployed", "numeric"), null);
eq("inline variant is preferred for fragments", tr.translate("No ", false, true), "没有 ");
eq("standalone wording otherwise", tr.translate("No"), "否");
tr.translate("Zebra crossing ahead of schedule");
eq("unrelated text tries few rules (prefilter)", tr.lastTried() <= 1, true);
eq("600+ character strings skip the pattern phase", tr.translate("Status: " + "x".repeat(700)), null);

section("what may be touched (verdict)");
const v = (tag, cls, attrs = {}) => verdict(tag, cls, (n) => (n in attrs ? attrs[n] : null));
const full = SKIP_CHILDREN | SKIP_SELF;
eq("div", v("DIV", null), 0);
eq("pre", v("PRE", null), full);
eq("code", v("CODE", null), full);
eq("script", v("SCRIPT", null), full);
eq("style", v("STYLE", null), full);
eq("svg <text>", v("text", null), full);
eq("textarea: content skipped, own attributes allowed", v("TEXTAREA", null), SKIP_CHILDREN);
eq("input: value never read, own attributes allowed", v("INPUT", null), SKIP_CHILDREN);
eq("contenteditable", v("DIV", null, { contenteditable: "true" }), full);
eq("contenteditable=\"\"", v("DIV", null, { contenteditable: "" }), full);
eq("contenteditable=false is ordinary", v("DIV", null, { contenteditable: "false" }), 0);
eq("data-no-i18n", v("DIV", null, { "data-no-i18n": "" }), full);
eq("data-i18n-skip", v("SPAN", null, { "data-i18n-skip": "" }), full);
eq(".xterm", v("DIV", "terminal xterm"), full);
eq(".xterm-rows", v("DIV", "xterm-rows"), full);
eq("class that merely contains the letters", v("DIV", "nextermal"), 0);
eq("font-mono -> exact only", v("SPAN", "text-xs font-mono"), MONO);
eq("font-monospace is not font-mono", v("SPAN", "font-monospace"), 0);

section("DOM runtime: first pass");
const rt = createRuntime();
const title = h("h1", { class: "text-lg uppercase font-mono" }, "Cron Jobs");
const monoData = h("span", { class: "font-mono" }, "3 sites on web-01");
const count = h("p", null, "3", " ", "site", "s");
const unit = h("p", null, "5", "s");
const fragment = h("p", null, "No ", h("code", null, ".sql.gz"), " file is in ", h("code", null, "/var/backups"));
const input = h("input", { placeholder: "Search sites...", value: "Save" });
const textarea = h("textarea", { placeholder: "Search sites..." }, "Save");
const img = h("img", { alt: "Logo", title: "Close", "aria-label": "Close" });
const pre = h("pre", null, "Save");
const code = h("code", { title: "Save" }, "Save");
const editable = h("div", { contenteditable: "true" }, h("p", null, "Save"));
const term = h("div", { class: "xterm" }, h("div", { class: "xterm-rows" }, h("span", null, "Save")));
const marked = h("div", { "data-no-i18n": "" }, h("button", { title: "Save" }, "Save"));
const escape = h("span", { "data-i18n-skip": "" }, "Save");
const svg = h("svg", null, h("text", null, "Save"), h("title", null, "Save"));
const select = h("select", null, h("option", null, "English"), h("option", { value: "s" }, "Sites"));
const button = h("button", null, "  Save ");
const userData = h("td", null, "my-site-01");
for (const n of [title, monoData, count, unit, fragment, input, textarea, img, pre, code, editable, term, marked, escape, svg, select, button, userData]) body.append(n);
const elementsBefore = structural;

rt.enable(tr);
eq("plain text", button.text, "  保存 ");
eq("font-mono heading: exact hit translated", title.text, "计划任务");
eq("font-mono data: pattern refused", monoData.text, "3 sites on web-01");
eq("plural suffix node dropped after a translated word", count.text.replace(/\u200b/g, ""), "3 个站点");
eq("unit \"s\" after a number is left alone", unit.text, "5s");
eq("fragments around <code>: inline wording, code untouched", fragment.text, "没有 .sql.gz 文件位于 /var/backups");
eq("input placeholder translated", input.getAttribute("placeholder"), "搜索站点...");
eq("input value untouched", input.getAttribute("value"), "Save");
eq("textarea placeholder translated", textarea.getAttribute("placeholder"), "搜索站点...");
eq("textarea content untouched", textarea.text, "Save");
eq("alt / title / aria-label", [img.getAttribute("alt"), img.getAttribute("title"), img.getAttribute("aria-label")], ["标志", "关闭", "关闭"]);
eq("pre untouched", pre.text, "Save");
eq("code untouched (text and title)", [code.text, code.getAttribute("title")], ["Save", "Save"]);
eq("contenteditable untouched", editable.text, "Save");
eq(".xterm untouched", term.text, "Save");
eq("data-no-i18n subtree untouched (text and attribute)", [marked.text, marked.childNodes[0].getAttribute("title")], ["Save", "Save"]);
eq("data-i18n-skip untouched", escape.text, "Save");
eq("svg <text> untouched, svg <title> translated", [svg.childNodes[0].text, svg.childNodes[1].text], ["Save", "保存"]);
eq("option without value: label translated, original pinned as value", [select.childNodes[0].text, select.childNodes[0].getAttribute("value")], ["英语", "English"]);
eq("option with its own value keeps it", [select.childNodes[1].text, select.childNodes[1].getAttribute("value")], ["站点", "s"]);
eq("unknown text untouched", userData.text, "my-site-01");
eq("document.title", head.childNodes[0].text, "DockPanel");
eq("no node added or removed by the translator", structural, elementsBefore);
eq("t() helper", [rt.t("Save"), rt.t("Nope")], ["保存", "Nope"]);

section("DOM runtime: mutations, batching, no feedback loop");
framesRequested = 0;
eq("own writes of the first pass schedule nothing", [frame(), framesRequested], [0, 0]);
const row = h("tr", null, h("td", null, "Sites"), h("td", null, "Status: running"));
body.append(row);
body.append(h("p", null, "Dashboard"));
eq("nothing happens before the frame", row.text, "SitesStatus: running");
deliver();
eq("several mutations -> one frame requested", framesRequested, 1);
frame();
eq("added subtree translated in that frame", row.text, "站点状态：运行中");
const before = writes;
eq("translator's own writes do not schedule another frame", [frame(), frame(), writes - before], [0, 0, 0]);

const statusText = row.childNodes[1].childNodes[0];
statusText.nodeValue = "Status: stopped"; // React re-renders with new English
frame();
eq("React rewrites the text -> translated again", statusText.nodeValue, "状态：已停止");
statusText.nodeValue = "web-01";
frame();
eq("React writes untranslatable data -> left as is", statusText.nodeValue, "web-01");
input.setAttribute("placeholder", "Save");
frame();
eq("attribute change translated", input.getAttribute("placeholder"), "保存");
input.setAttribute("value", "Sites");
frame();
eq("value attribute is not observed", input.getAttribute("value"), "Sites");
head.childNodes[0].childNodes[0].nodeValue = "Sites";
frame();
eq("document.title change translated", head.childNodes[0].text, "站点");
const late = h("span", null, "Save");
term.childNodes[0].append(late);
pre.append("Sites");
frame();
eq("nodes added inside skipped subtrees stay untouched", [late.text, pre.text], ["Save", "SaveSites"]);
const lateMono = h("span", null, "5m ago");
title.append(lateMono);
frame();
eq("node added under font-mono inherits exact-only", lateMono.text, "5m ago");

section("DOM runtime: scale");
const table = h("table");
for (let i = 0; i < 5000; i++) table.append(h("tr", null, h("td", null, `site-${i}.example.com`), h("td", null, "running"), h("td", null, `${i % 60}m ago`), h("td", null, h("button", { title: "Close" }, "Save"))));
const w0 = writes;
const t0 = performance.now();
body.append(table);
frame();
const ms = performance.now() - t0;
eq("5000-row table: every translatable cell written exactly once", writes - w0, 5000 * 4);
eq("5000-row table translated in one frame, under 500 ms", ms < 500, true);
console.log(`     (${(ms).toFixed(1)} ms for 20000 cells + 5000 attributes in this fake DOM)`);
eq("and no follow-up work", [frame(), writes - w0], [0, 5000 * 4]);
body.remove(table);

section("DOM runtime: back to English and to Chinese again");
head.childNodes[0].childNodes[0].nodeValue = "Dashboard";
frame();
rt.disable();
eq("text restored", [button.text, title.childNodes[0].nodeValue, row.childNodes[0].text], ["  Save ", "Cron Jobs", "Sites"]);
eq("plural suffix restored", count.text, "3 sites");
eq("fragments restored", fragment.text, "No .sql.gz file is in /var/backups");
eq("attributes restored", [input.getAttribute("placeholder"), img.getAttribute("alt"), img.getAttribute("title")], ["Save", "Logo", "Close"]);
eq("pinned option value removed again", [select.childNodes[0].text, select.childNodes[0].hasAttribute("value")], ["English", false]);
eq("document.title restored", head.childNodes[0].text, "Dashboard");
eq("t() is the identity in English", rt.t("Save"), "Save");
body.append(h("p", null, "Save"));
eq("nothing is translated while English is active", [frame(), body.childNodes[body.childNodes.length - 1].text], [0, "Save"]);
rt.enable(tr);
eq("switching to Chinese re-applies", [button.text, count.text.replace(/\u200b/g, ""), input.getAttribute("placeholder"), head.childNodes[0].text], ["  保存 ", "3 个站点", "保存", "概览"]);
rt.disable();

section("optional: digit-only rules inside font-mono");
const rt2 = createRuntime({ monoPatterns: "numeric" });
const ago = h("span", { class: "font-mono" }, "5m ago");
const host = h("span", { class: "font-mono" }, "blog.example.com deployed");
body.append(ago);
body.append(host);
rt2.enable(tr);
eq("numeric rule applies", ago.text, "5 分钟前");
eq("free-text rule still refused", host.text, "blog.example.com deployed");
rt2.disable();

section("real dictionary");
const dict = await load("zh-CN.ts");
const real = createTranslator(dict.exact, dict.patterns);
const keys = Object.keys(dict.exact);
eq("every key is trimmed and single-spaced", keys.filter((k) => k !== k.trim() || /\s\s/.test(k)), []);
eq("every pattern is anchored at both ends", dict.patterns.filter(([re]) => !re.source.startsWith("^") || !re.source.endsWith("$")).map(([re]) => re.source), []);
eq("no pattern is global or sticky", dict.patterns.filter(([re]) => /[gy]/.test(re.flags)).length, 0);
const groupCount = (re) => new RegExp(re.source + "|").exec("").length - 1;
eq("templates only use captures that exist", dict.patterns.filter(([re, tpl]) => [...tpl.matchAll(/\$T?(\d)/g)].some((m) => +m[1] > groupCount(re))).map(([re]) => re.source), []);
eq("glossary: Dashboard", real.translate("Dashboard"), "概览");
eq("glossary: Cron Jobs", real.translate("Cron Jobs"), "计划任务");
eq("glossary: Loading...", real.translate("Loading..."), "加载中...");
eq("product names stay", [real.translate("Docker"), real.translate("WordPress"), real.translate("DNS"), real.translate("Dock"), real.translate("Panel")], [null, null, null, null, null]);
eq("real pattern: relative time", real.translate("5m ago"), "5 分钟前");
let worst = 0;
for (const s of ["Zebra crossing ahead", "example.com", "A perfectly ordinary sentence that is not in the dictionary.", "12 widgets"]) { real.translate(s); worst = Math.max(worst, real.lastTried()); }
console.log(`     (${keys.length} exact entries, ${dict.patterns.length} rules; an unknown string runs at most ${worst} of them)`);
eq("unknown strings run only a fraction of the rules", worst < dict.patterns.length / 3, true);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
