// 两个小模块：每个标签页各记各的节点；清 CDN 缓存有节点失败时如实说。
// 用法：node scripts/plus/tests/web/tabs-purge.mjs   （前端依赖要先装好；FRONTEND 可指定前端目录）
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const front = resolve(process.env.FRONTEND || join(dirname(fileURLToPath(import.meta.url)), "../../../../panel/frontend"));
const vite = await import(pathToFileURL(join(front, "node_modules/vite/dist/node/index.js")).href);
const load = async (name) => {
  const file = join(front, "src/plus", name);
  const js = (await (vite.transformWithOxc ?? vite.transformWithEsbuild)(readFileSync(file, "utf8"), file, { sourcemap: false })).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
};
const { getActiveServer, setActiveServer } = await load("activeServer.ts");
const { purgeReport } = await load("purge.ts");

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n        want ${JSON.stringify(want)} got ${JSON.stringify(got)}`}`);
};

const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }; };
const put = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true });
put("localStorage", store());
const tab = () => { const s = store(); return (f) => { put("sessionStorage", s); return f(); }; };
const [a, b, c] = [tab(), tab(), tab()];
eq("什么都没选过", a(getActiveServer), null);
a(() => setActiveServer("node-1"));
eq("新标签页沿用最近一次选的", b(getActiveServer), "node-1");
a(() => setActiveServer("node-2"));
eq("自己切换后是新节点", a(getActiveServer), "node-2");
eq("另一个标签页不跟着变", b(getActiveServer), "node-1");
eq("再开的标签页是最新选的", c(getActiveServer), "node-2");
a(() => setActiveServer(null));
eq("退出登录后不留", a(getActiveServer), null);

const name = (id) => ({ x: "上海", y: "北京" })[id];
eq("都清了", purgeReport([{ server_id: "x", ok: true, removed: 3 }, { server_id: "y", ok: true, removed: 4 }], name), { done: "已在 2 个节点上清除 7 条缓存。", failed: "" });
const some = purgeReport([{ server_id: "x", ok: true, removed: 3 }, { server_id: "y", ok: false, error: "节点不可达" }], name);
eq("有一个没清成：两边都说", [some.done, some.failed.includes("有 1 个节点没有清除"), some.failed.includes("北京（节点不可达）")], ["已在 1 个节点上清除 3 条缓存。", true, true]);
const none = purgeReport([{ server_id: "y", ok: false }], name);
eq("一个都没清成时不说成功", [none.done, none.failed.includes("没有清除任何缓存")], ["", true]);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
