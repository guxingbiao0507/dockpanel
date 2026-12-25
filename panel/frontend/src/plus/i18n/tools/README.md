# i18n 工具

本目录下的脚本不参与打包，只用于维护 `../zh-CN.ts`。全部无依赖，Node 22.18 及以上可直接运行（会直接加载 `.ts` 源文件）。

| 文件 | 作用 |
| --- | --- |
| `extract.mjs` | 扫描上游源码，列出候选界面字符串，并与词典比对 |
| `skip.mjs` | 有意不翻译的字符串及原因 |
| `selftest.mjs` | 翻译逻辑与 DOM 运行时的自测 |

## 整体思路

上游界面只有英文，而且每天都在变。这一层不改动任何上游文件（`main.tsx` 里的一行 `import "./plus/i18n";` 除外），而是在运行时观察 DOM：

- `../index.ts`：入口。语言取自 `localStorage["dp-lang"]`，否则浏览器语言以 `zh` 开头时为 `zh-CN`，其余为 `en`。导出 `getLang()`、`setLang()`、`t()`，切换时在 `window` 上触发 `dp-lang-change` 事件。词典是独立的懒加载分块，只有语言为 `zh-CN` 时才会请求。
- `../runtime.ts`：`MutationObserver` 翻译器。只改写文本节点的 `nodeValue` 以及 `placeholder`、`title`、`aria-label`、`alt` 四个属性，不增删、不包裹任何节点。原文保存在 `WeakMap` 中，切回英文时原样还原，无需刷新。
- `../zh-CN.ts`：词典。`exact` 为整句精确匹配，`patterns` 为带变量的有序规则。
- `../LangToggle.tsx`：“中 / EN” 切换按钮，无 props，放在任意位置即可。

## 合并上游之后

在 `panel/frontend` 目录下执行：

```bash
node src/plus/i18n/tools/extract.mjs
```

输出包括：

- 汇总：候选数、已翻译、有意跳过、缺失、过期的词典键；
- 按源文件的统计表（cand / done / skip / miss）；
- `missing strings`：源码里新出现、词典里还没有的字符串，附文件和行号；
- `missing templates`：新出现的模板字符串（带 `${…}`），需要写一条规则；
- `dictionary keys no longer found in the sources`：上游已删除或改写的旧键，可以删掉。

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--missing` | 只列出缺失项 |
| `--strict` | 有缺失时退出码为 1，可用于 CI |
| `--json out.json` | 输出完整的机器可读结果 |
| `--mono` | 列出只出现在 `font-mono` 内的模板 |
| `--stale-patterns` | 同时检查不再匹配任何源码模板的规则 |
| `--quiet` | 只输出汇总 |

目标是每次合并后 `missing` 回到 0。

## 处理缺失项

### 普通字符串

在 `zh-CN.ts` 的 `exact` 中，找到对应源文件的注释分组，加一行：

```ts
"Rebuild index": "重建索引",
```

键必须与源码中的英文完全一致（区分大小写，首尾空白去掉，内部连续空白合并为一个空格）。同一个字符串全站只需要一条。

### 带变量的字符串

源码里的 `` `Deleted ${n} files from ${host}` `` 在提取结果中显示为 `Deleted {1} files from {2}`。在 `patterns` 中加一条规则：

```ts
[/^Deleted (\d+) files from (.+)$/, "已从 $2 删除 $1 个文件"],
```

规则说明：

- 正则必须首尾锚定（`^…$`），不要加 `g` 或 `i` 标志；
- `$1`…`$9` 原样插入捕获内容；`$T1`…`$T9` 会先把捕获内容拿去查词典（先 `exact`，再 `patterns`），查不到则保留原文，适用于捕获内容本身是状态词的情况，例如 `Status: running`；
- 数量用 `(\d+)`，不要用 `(.+)`，范围越窄越不容易误伤用户数据；
- 单复数用非捕获分组：`alert(?:|s)`；
- 顺序即优先级，第一条匹配的规则生效。更具体的规则放前面；以变量开头的规则（`^(.+?) failed$` 这类）放在最后一段。

### JSX 片段

`<p>No <code>.sql.gz</code> file is in <code>{dir}</code></p>` 会渲染成多个文本节点，每个节点单独翻译，所以译文要按原顺序读起来通顺。两个辅助手段：

- 以 `~` 开头的键是“句中片段”专用译法：只有当文本节点不是父元素的唯一子节点时才会使用。例如 `"No": "否"` 与 `"~No": "没有"` 可以并存；`"~is": ""` 表示在句中直接省略。
- `{n} site{n === 1 ? "" : "s"}` 中单独成节点的复数后缀 `s` / `es`，在前一个词被翻译后会自动隐藏，不需要写词典。

### 不该翻译的内容

产品名、协议名、单位、命令、配置示例、占位示例值等，加到 `skip.mjs`：

- `skipExact`：字符串（或 `{1}` 形式的模板）到原因的映射；
- `skipRules`：`[正则, 原因]`，用于成批的同类字符串。

每一条都要写原因。“还没来得及翻译”不是原因，应当留在 missing 里。

## 运行时不会翻译的位置

- `pre`、`code`、`kbd`、`samp`、`script`、`style`、`textarea` 的内容，`input` 的值；
- `[contenteditable]`、`.xterm`（终端）、SVG 的 `text`；
- 带 `data-no-i18n` 或 `data-i18n-skip` 属性的元素及其整个子树；
- `font-mono` 内的文本只在词典精确命中时翻译，规则一律不生效（等宽字体里多半是域名、路径、命令）；
- 不含 ASCII 字母的字符串、超过 600 个字符的字符串不走规则。

上游某处被误翻译时，不要改上游文件；优先收紧或删除对应的词典条目。自己写的页面可以在元素上加 `data-i18n-skip`。

### font-mono 中的模板

上游把 `font-mono` 也当作标题和徽标的样式使用，因此有少量模板（`--mono` 可列出）虽然有规则，默认仍显示英文。如果希望其中“捕获内容全是数字”的规则生效（如 `3 registered`、`5d since last backup`），把 `index.ts` 中的

```ts
const runtime = createRuntime();
```

改为

```ts
const runtime = createRuntime({ monoPatterns: "numeric" });
```

带自由文本捕获的规则在 `font-mono` 中始终不生效。

## 在自己的代码里使用

```ts
import { t, getLang, setLang } from "../plus/i18n";

t("Save");            // 中文界面下返回 “保存”，否则原样返回
setLang("zh-CN");     // 或 "en"
window.addEventListener("dp-lang-change", (e) => { /* (e as CustomEvent).detail */ });
```

`window.alert` / `confirm` / `prompt` 的提示文本已自动经过 `t()`。

## 自测

```bash
node src/plus/i18n/tools/selftest.mjs
```

用一个最小的假 DOM 验证：精确匹配与空白保留、规则与 `$T`、各类跳过规则、`font-mono` 只精确匹配、复数后缀与句中片段、按帧批处理且无反馈循环、五千行表格、切回英文还原与再次切到中文，以及真实词典的结构检查（键已规范化、规则首尾锚定、模板引用的捕获组存在）。修改 `runtime.ts` 或大批量改词典后请运行一次。

## 已知限制

- 后端返回的错误信息、通知正文等不在前端源码里，提取器看不到，会保持英文；常见的可以手动加进词典。
- 用户数据如果恰好与某个词典键完全相同（例如把站点命名为 `Sites`），会被翻译。`font-mono` 内只受精确键影响；确有冲突时删除该键或在 `skip.mjs` 中说明。
- 命令面板、站点搜索等在 JS 内部按英文原文过滤，界面显示中文，但搜索时仍需输入英文。
- 由多段表达式拼接而成的句子只能逐段翻译，语序可能不够自然。
