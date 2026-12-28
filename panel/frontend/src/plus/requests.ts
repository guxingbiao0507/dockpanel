// 原版 api 之外的几种请求：可能超过 5 分钟的操作、取全部分页、删站前必须先备份成功。
import { api, ApiError } from "../api";
import { getActiveServer } from "./activeServer";

interface Running { job: string; running: true }
const isRunning = (v: unknown): v is Running => !!v && typeof v === "object" && (v as Running).running === true && typeof (v as Running).job === "string";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 面板对做得久的操作先回一个任务编号，这里一直等到它有结果；结果和错误都与直接返回时一样。 */
export async function longJob<T>(first: Promise<T>): Promise<T> {
  let out: unknown = await first;
  let misses = 0;
  while (isRunning(out)) {
    const path = `/plus/jobs/${out.job}`;
    try {
      out = await api.get(path);
      misses = 0;
    } catch (e) {
      // 网络抖动或面板短暂没响应不等于任务失败；任务自己的错误原样抛出
      const shaky = !(e instanceof ApiError) || (e.status >= 502 && !e.body?.error);
      if (!shaky || ++misses > 20) throw e;
      await sleep(3000);
    }
  }
  return out as T;
}

const PAGE = 200;

/** 列表接口一次最多给 200 条，默认只给 100 条：一页页取完。 */
export async function listAll<T extends { id: string }>(path: string): Promise<T[]> {
  const seen = new Map<string, T>();
  for (let offset = 0; ; offset += PAGE) {
    const page = await api.get<T[]>(`${path}?limit=${PAGE}&offset=${offset}`);
    for (const x of page) seen.set(x.id, x);
    if (page.length < PAGE) return [...seen.values()];
  }
}

/** 删除站点。面板先备份一次，备份不成功就不删（错误的 code 是 backup_failed），除非明说不要备份。 */
export async function deleteSite(id: string, withoutBackup = false): Promise<void> {
  if (withoutBackup) {
    await api.delete(`/sites/${id}`);
    return;
  }
  const headers: Record<string, string> = { "X-Requested-With": "DockPanel", "X-Require-Backup": "1" };
  const server = getActiveServer();
  if (server) headers["X-Server-Id"] = server;
  const res = await fetch(`/api/sites/${id}`, { method: "DELETE", credentials: "same-origin", headers });
  if (res.ok) return;
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data.code, data as Record<string, unknown>);
}
