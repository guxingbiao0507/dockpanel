/** 「一段文字 ⇄ 一组值」的输入框用的转换。
 *  输入框必须显示用户正在打的原文：如果每按一个键就用解析后的结果重新拼出文字，
 *  刚按下的回车、空格会被当成空行、空项去掉，永远打不进去。 */
export interface Shape<T> { format: (v: T) => string; parse: (s: string) => T }

export const toLines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
export const toWords = (s: string) => s.split(/[\s,，]+/).filter(Boolean);

export const LINES: Shape<string[]> = { format: (v) => v.join("\n"), parse: toLines };
export const WORDS: Shape<string[]> = { format: (v) => v.join(" "), parse: toWords };

/** 每行一条「KEY=value」 */
export const parseVars = (t: string): Record<string, string> => Object.fromEntries(toLines(t).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1)]));
/** 没写成 KEY=value 的是第几行。只报行号：那一行可能就是密钥。 */
export const badVars = (t: string) => t.split("\n").flatMap((l, i) => (l.trim() && l.trim().indexOf("=") < 1 ? [i + 1] : []));

/** 每行一条「原文本 => 新文本」 */
export const PAIRS: Shape<[string, string][]> = {
  format: (v) => v.map(([a, b]) => `${a} => ${b}`).join("\n"),
  parse: (s) => s.split("\n").filter((l) => l.includes("=>")).map((l) => { const k = l.indexOf("=>"); return [l.slice(0, k).trim(), l.slice(k + 2).trim()] as [string, string]; }),
};

/** 外面的值变了以后输入框该显示什么：变化正是用户打出来的，原文不动；否则按新值重写。 */
export function follow<T>(text: string, value: T, shape: Shape<T>): string {
  return JSON.stringify(shape.parse(text)) === JSON.stringify(value) ? text : shape.format(value);
}
