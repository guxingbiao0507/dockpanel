import { useEffect, useState } from "react";
import { getLang, setLang, LANG_EVENT, type Lang } from "./index";

/** 中 / EN switch. Mount it anywhere; it follows changes made elsewhere. */
export default function LangToggle() {
  const [lang, setCurrent] = useState<Lang>(getLang);

  useEffect(() => {
    const sync = () => setCurrent(getLang());
    window.addEventListener(LANG_EVENT, sync);
    return () => window.removeEventListener(LANG_EVENT, sync);
  }, []);

  const zh = lang === "zh-CN";
  return (
    <button
      type="button"
      data-no-i18n
      onClick={() => setLang(zh ? "en" : "zh-CN")}
      title={zh ? "Switch to English" : "切换到中文"}
      aria-label={zh ? "Switch to English" : "切换到中文"}
      aria-pressed={zh}
      className="px-2 py-1 bg-dark-700 text-dark-200 hover:bg-dark-600 rounded text-xs transition-colors"
    >
      <span className={zh ? "text-dark-50 font-medium" : "opacity-60"}>中</span>
      <span className="mx-1 opacity-40">/</span>
      <span className={zh ? "opacity-60" : "text-dark-50 font-medium"}>EN</span>
    </button>
  );
}
