// 当前管理的是哪个节点。每个浏览器标签页各记各的：在一个标签页切换节点，不会让另一个
// 标签页的操作悄悄发到新节点上。新开的标签页沿用最近一次选的。
const KEY = "dp-active-server";

export function getActiveServer(): string | null {
  const mine = sessionStorage.getItem(KEY);
  if (mine) return mine;
  const last = localStorage.getItem(KEY);
  // 从第一次用到起就定下来，之后别的标签页再切换也不跟着变
  if (last) sessionStorage.setItem(KEY, last);
  return last;
}

export function setActiveServer(id: string | null): void {
  for (const s of [sessionStorage, localStorage]) {
    if (id) s.setItem(KEY, id);
    else s.removeItem(KEY);
  }
}
