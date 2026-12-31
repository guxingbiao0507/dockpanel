// 原版终端页的入口。网站终端照旧：向面板要一张票据，浏览器直连本机的节点代理。
// 服务器（root）终端改走面板中转（/api/plus/terminal/ws）：和节点终端一样留下会话、命令和录像。
// 中转只对管理员开放；不是管理员、或者是网站终端时返回 null，原版页面照旧去取票据（拒绝说明也由它给）。
import { api } from "../api";

export interface PlusTerminalTicket {
  token: string;
  domain: string | null;
  /** 有它就不用票据，直接连这个地址 */
  relay?: (cols: number, rows: number) => string;
}

export async function plusTerminalRelay(qs: string): Promise<PlusTerminalTicket | null> {
  if (!qs) {
    const admin = await api.get("/plus/terminal/settings").then(() => true, () => false);
    if (admin) {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return { token: "", domain: null, relay: (cols, rows) => `${proto}//${window.location.host}/api/plus/terminal/ws?server=local&cols=${cols}&rows=${rows}` };
    }
  }
  return null;
}
