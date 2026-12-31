import { useEffect, useMemo, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Card, Page } from "../ui";
// 和 docs/plus/manual.md 是同一份（scripts/plus/sync-upstream.sh --check 会核对两份一致）
import source from "../manual.md?raw";
import "../manual.css";

/** GitHub 给标题生成锚点的规则：小写、去掉标点、空格换成连字符。目录里的链接按这个写的。 */
export const slug = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

/** 手册里指向其他文档的相对链接在面板里打不开：留下文字，注明是哪份文档。 */
export function toHtml(md: string): string {
  const local = md.replace(/\[([^\]]+)\]\((?!#|https?:)([^)#\s]+)(#[^)]*)?\)/g, (_m, text: string, file: string) => `${text}（项目文档 docs/plus/${file}）`);
  return DOMPurify.sanitize(marked.parse(local, { async: false, gfm: true }));
}

export default function PlusManual() {
  const box = useRef<HTMLDivElement>(null);
  const html = useMemo(() => toHtml(source), []);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.querySelectorAll("h1, h2, h3").forEach((h) => { h.id = slug(h.textContent ?? ""); });
    el.querySelectorAll<HTMLAnchorElement>("a[href^='http']").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
    const go = (hash: string) => document.getElementById(decodeURIComponent(hash.replace(/^#/, "")))?.scrollIntoView({ behavior: "smooth", block: "start" });
    const click = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest("a");
      const href = a?.getAttribute("href") ?? "";
      if (!href.startsWith("#")) return;
      e.preventDefault();
      history.replaceState(null, "", href);
      go(href);
    };
    el.addEventListener("click", click);
    if (window.location.hash) go(window.location.hash);
    return () => el.removeEventListener("click", click);
  }, [html]);
  return (
    <Page title="使用手册" subtitle="按“要做什么事”写的操作说明。这一页的地址可以直接发给同事。">
      <Card>
        <div ref={box} className="plus-manual" dangerouslySetInnerHTML={{ __html: html }} />
      </Card>
    </Page>
  );
}
