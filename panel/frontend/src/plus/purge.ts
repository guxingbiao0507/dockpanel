// 清缓存之后怎么跟人说：有节点没清成时不能说成功，那里的访客看到的还是旧内容。
export interface PurgeNode { server_id: string; ok: boolean; removed?: number; error?: string }

export function purgeReport(nodes: PurgeNode[], name: (id: string) => string): { done: string; failed: string } {
  const good = nodes.filter((n) => n.ok);
  const bad = nodes.filter((n) => !n.ok);
  const done = good.length ? `已在 ${good.length} 个节点上清除 ${good.reduce((a, n) => a + (n.removed ?? 0), 0)} 条缓存。` : "";
  if (!bad.length) return { done, failed: "" };
  const list = bad.map((n) => `${name(n.server_id)}（${n.error || "没有说明原因"}）`).join("；");
  return { done, failed: `${good.length ? `有 ${bad.length} 个节点没有清除` : "没有清除任何缓存"}，访客在这些节点上仍可能看到旧内容，恢复后请再清一次：${list}` };
}
