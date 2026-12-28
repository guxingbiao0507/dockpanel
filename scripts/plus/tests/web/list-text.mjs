// 「一组值」的输入框：逐个按键打进去的回车和空格不能丢。
// 用法：node scripts/plus/tests/web/list-text.mjs   （前端依赖要先装好；FRONTEND 可指定前端目录）
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const front = resolve(process.env.FRONTEND || join(dirname(fileURLToPath(import.meta.url)), "../../../../panel/frontend"));
const vite = await import(pathToFileURL(join(front, "node_modules/vite/dist/node/index.js")).href);
const plus = join(front, "src/plus");
const file = join(plus, "listText.ts");
const js = (await (vite.transformWithOxc ?? vite.transformWithEsbuild)(readFileSync(file, "utf8"), file, { sourcemap: false })).code;
const { LINES, WORDS, PAIRS, follow, parseVars, badVars } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n        want ${JSON.stringify(want)} got ${JSON.stringify(got)}`}`);
};

// 和 ParsedInput 一样：每个键之后，页面拿到解析出的值，输入框再按这个值决定显示什么
const type = (shape, keys, text = "") => {
  let value = shape.parse(text);
  for (const k of keys) {
    text += k;
    value = shape.parse(text);
    text = follow(text, value, shape);
  }
  return { text, value };
};
eq("逐键打多行", type(LINES, "a.com\nb.com\n"), { text: "a.com\nb.com\n", value: ["a.com", "b.com"] });
eq("cron 表达式里的空格", type(LINES, "*/5 * * * *\n0 3 * * *"), { text: "*/5 * * * *\n0 3 * * *", value: ["*/5 * * * *", "0 3 * * *"] });
eq("空格分隔的词", type(WORDS, "jpg png "), { text: "jpg png ", value: ["jpg", "png"] });
eq("内容替换从空白开始打", type(PAIRS, "old => new\na=>b"), { text: "old => new\na=>b", value: [["old", "new"], ["a", "b"]] });
eq("外面换了值就跟着换", follow("a.com\n", ["x.com", "y.com"], LINES), "x.com\ny.com");
eq("外面没换值就不动原文", follow("a.com\n\n", ["a.com"], LINES), "a.com\n\n");

eq("变量的值里可以有等号", parseVars("A=1\n\nURL=x?a=b"), { A: "1", URL: "x?a=b" });
eq("没写成 KEY=value 的行会被指出来", badVars("A=1\nsecret\n\n=x\nB="), [2, 4]);

// 别再写回老写法：把一组值拼成文字直接放进受控的输入框
const files = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : e.name.endsWith(".tsx") ? [join(d, e.name)] : []));
eq("页面里没有会吞键的输入框", files(plus).filter((f) => /<(?:input|textarea)\b[^>]*?\svalue=\{[^}\n]*\.(?:join|map)\(/.test(readFileSync(f, "utf8"))), []);

console.log(`\n== ${failed ? "有" : "没有"}失败`);
process.exit(failed ? 1 : 0);
