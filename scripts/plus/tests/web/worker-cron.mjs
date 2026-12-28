// Workers 运行时的定时规则：和 Cloudflare 的含义一致，以前建的沿用原来的星期算法。
// 用法：node scripts/plus/tests/web/worker-cron.mjs
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../../../panel/agent/src/plus/assets/workers-runtime/server.mjs", import.meta.url), "utf8");
const part = src.slice(src.indexOf("const MONTHS ="), src.lastIndexOf("// ----", src.indexOf("// Manifest validation")));
const { parseCron, cronMatches } = new Function(part + ";return { parseCron, cronMatches }")();

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n        want ${JSON.stringify(want)} got ${JSON.stringify(got)}`}`);
};
// 某个月里会执行的日子（month 从 1 起）
const days = (expr, year, month, classic) => {
  const c = parseCron(expr, classic);
  return Array.from({ length: new Date(Date.UTC(year, month, 0)).getUTCDate() }, (_, i) => i + 1).filter((d) => cronMatches(c, new Date(Date.UTC(year, month - 1, d, 2, 0))));
};
const no = (expr, classic) => { try { parseCron(expr, classic); return false; } catch { return true; } };

// 2026 年 11 月 1 日是周日
eq("1 是周日", days("0 2 * * 1", 2026, 11), [1, 8, 15, 22, 29]);
eq("SUN 也是周日", days("0 2 * * sun", 2026, 11), [1, 8, 15, 22, 29]);
eq("2-6 是周一到周五", days("0 2 * * 2-6", 2026, 11).slice(0, 6), [2, 3, 4, 5, 6, 9]);
eq("MON-FRI 和 2-6 一样", days("0 2 * * mon-fri", 2026, 11), days("0 2 * * 2-6", 2026, 11));
eq("旧算法里 1 是周一", days("0 2 * * 1", 2026, 11, true), [2, 9, 16, 23, 30]);
eq("旧算法里 0 和 7 都是周日", [days("0 2 * * 0", 2026, 11, true), days("0 2 * * 7", 2026, 11, true)], [[1, 8, 15, 22, 29], [1, 8, 15, 22, 29]]);
eq("6L 是最后一个周五", days("0 2 * * 6L", 2026, 11), [27]);
eq("friL 一样", days("0 2 * * friL", 2026, 11), [27]);
eq("2#1 是第一个周一", days("0 2 * * 2#1", 2026, 11), [2]);
eq("L 是月底", [days("0 2 L * *", 2026, 11), days("0 2 L * *", 2028, 2)], [[30], [29]]);
eq("LW 是最后一个工作日", [days("0 2 LW * *", 2026, 11), days("0 2 LW * *", 2026, 10), days("0 2 LW * *", 2026, 5)], [[30], [30], [29]]);
eq("15W 是离 15 日最近的工作日", days("0 2 15W * *", 2026, 11), [16]);
eq("1W 不会跑到上个月", days("0 2 1W * *", 2026, 8), [3]);
eq("31W 在没有 31 日的月份不执行", days("0 2 31W * *", 2026, 11), []);
eq("可以和普通日子混写", days("0 2 5,L * *", 2026, 11), [5, 30]);
eq("每天", days("0 2 * * *", 2026, 11).length, 30);
eq("日和星期都写了，满足一个就执行", days("0 2 10 * 1", 2026, 11), [1, 8, 10, 15, 22, 29]);
eq("看不懂的不接受", ["0 2 * * 0", "0 2 * * 8", "0 2 * * 6#6", "0 2 32W * *", "0 2 * * L", "0 2 * *", "0 2 , * *"].map((e) => no(e)), Array(7).fill(true));

console.log(`\n== ${failed ? "有" : "没有"}失败`);
process.exit(failed ? 1 : 0);
