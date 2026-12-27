// 后台任务的进度。和原版的 ProvisionLog 读同一个接口，但连接断了会自己重连：
// 恢复备份的最后一步会重启 nginx，面板自己的连接也跟着断，不重连就永远停在「进行中」。
import { useEffect, useRef, useState } from "react";
import { t as translate } from "../i18n";
import { useT } from "./kit";

interface Step { step: string; label: string; status: "pending" | "in_progress" | "done" | "error"; message?: string }

const RETRY_MS = 2000;
const TRIES = 15;

export default function JobSteps({ sseUrl, onComplete }: { sseUrl: string; onComplete: () => void }) {
  const t = useT();
  const [steps, setSteps] = useState<Step[]>([]);
  const [lost, setLost] = useState(false);
  const done = useRef(onComplete);
  useEffect(() => { done.current = onComplete; });

  useEffect(() => {
    let es: EventSource | null = null;
    let timer = 0;
    let misses = 0;
    let stopped = false;
    setSteps([]);
    setLost(false);
    const open = () => {
      es = new EventSource(sseUrl);
      es.onmessage = (event) => {
        let s: Step;
        try {
          s = JSON.parse(event.data);
        } catch {
          return;
        }
        misses = 0;
        // 重连后服务端会把之前的步骤重发一遍，按步骤名覆盖即可
        setSteps((old) => (old.some((x) => x.step === s.step) ? old.map((x) => (x.step === s.step ? s : x)) : [...old, s]));
        if (s.step === "complete") {
          stopped = true;
          es?.close();
          done.current();
        }
      };
      es.onerror = () => {
        es?.close();
        if (stopped) return;
        if (++misses > TRIES) {
          setLost(true);
          done.current();
          return;
        }
        timer = window.setTimeout(open, RETRY_MS);
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      es?.close();
    };
  }, [sseUrl]);

  const end = steps.find((s) => s.step === "complete");
  const bad = end?.status === "error" || steps.some((s) => s.status === "error");
  const mark = (s: Step["status"]) => (s === "done" ? <span className="text-rust-400">✓</span> : s === "error" ? <span className="text-danger-500">✗</span> : <span className="text-dark-300">…</span>);
  return (
    <div className="mb-6 rounded border border-dark-600 px-4 py-3 text-sm leading-6" role="status">
      {steps.filter((s) => s.step !== "complete").map((s) => (
        <div key={s.step} className="py-0.5">
          {mark(s.status)} <span className="ml-1">{translate(s.label)}</span>
          {s.message && <pre className="ml-5 whitespace-pre-wrap">{translate(s.message)}</pre>}
        </div>
      ))}
      {end ? <div className={`pt-1 font-medium ${bad ? "text-danger-500" : "text-rust-400"}`}>{translate(end.label)}</div>
        : lost ? <div className="pt-1 text-danger-500">{t("读不到进度了，任务可能已经结束，请以实际结果为准", "Progress is unavailable; the task may have finished, please check the result")}</div>
          : <div className="pt-1 text-dark-300">{t("执行中…", "Working…")}</div>}
    </div>
  );
}
