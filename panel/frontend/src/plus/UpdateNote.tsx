// Plus 版不能用面板自带的更新：能下载到的只有原版程序，换上后 Plus 功能会全部消失。
import { useT } from "./bt/kit";

/** 原版的更新页据此停用几个按钮 */
export const PLUS_BUILD: boolean = true;

export default function UpdateNote() {
  const t = useT();
  return (
    <div className="px-4 py-3 rounded-lg border border-warn-500/30 bg-warn-500/10 text-sm text-warn-500" data-no-i18n>
      <p>{t("当前是 Plus 版，面板和节点都不能在这里更新，节点自动更新也不会执行：能下载到的只有原版程序，换上后 Plus 功能会全部消失。", "This is a Plus build. The panel and its nodes cannot be updated from here, and node auto-update does not run: the only downloads are upstream's, and installing one removes every Plus feature.")}</p>
      <p className="mt-1">{t("要跟上原版：把原版的新提交合并进 plus 分支，重新编译后替换程序，做法见仓库里的 docs/plus/UPSTREAM-SYNC.md。", "To catch up with upstream, merge its commits into the plus branch, build, and replace the programs. See docs/plus/UPSTREAM-SYNC.md.")}</p>
    </div>
  );
}
