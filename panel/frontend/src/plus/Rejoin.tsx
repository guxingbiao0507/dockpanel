// 原版「服务器」页里的一行：重新获取节点的接入命令。删掉再加会丢掉这个节点的网站等记录。
import { useState } from "react";
import { api, ApiError } from "../api";

export default function Rejoin({ id }: { id: string }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const get = async () => {
    setError("");
    try {
      setText((await api.post<{ install_script: string }>(`/plus/servers/${id}/rejoin`, {})).install_script);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to get the join command");
    }
  };
  return (
    <div className="mt-3 pt-3 border-t border-dark-700 text-xs font-mono">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <span className="text-dark-300 uppercase tracking-widest text-[10px]">Join command</span>
          <span className="ml-2 text-dark-200">run it on the node again to reconnect it; do not delete the server, its sites go with it</span>
        </div>
        <button onClick={() => { void get(); }} className="px-3 py-1 bg-dark-700 text-dark-200 rounded text-[11px] hover:bg-dark-600 transition-colors whitespace-nowrap">Get command</button>
      </div>
      {error && <div className="mt-2 text-danger-400">{error}</div>}
      {text && <pre className="mt-2 bg-dark-950 border border-dark-600 rounded-lg p-3 text-rust-400 whitespace-pre-wrap break-all">{text}</pre>}
    </div>
  );
}
