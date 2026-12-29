// Plus 版不能用面板自带的更新：能下载到的只有原版程序，换上后 Plus 功能会全部消失。
import { useT } from "./bt/kit";

/** 原版的更新页据此停用几个按钮 */
export const PLUS_BUILD: boolean = true;
// 分开写，构建时的改名（brand.ts）不会动它：这里要写出原项目的名字
const UPSTREAM = "Dock" + "Panel";

export default function UpdateNote() {
  const t = useT();
  return (
    <div className="px-4 py-3 rounded-lg border border-warn-500/30 bg-warn-500/10 text-sm text-warn-500" data-no-i18n>
      <p>{t("面板和节点都不能在这里更新，节点自动更新也不会执行：这里能下载到的只有原版程序，换上后这一版新增的功能会全部消失。", "The panel and its nodes cannot be updated from here, and node auto-update does not run: the only downloads are upstream's, and installing one removes every feature added in this build.")}</p>
      <p className="mt-1">{t("用安装命令装的，在服务器上执行 bash /opt/dockpanel/scripts/update.sh 升级；自己编译的，做法见仓库里的 docs/plus/README.md。", "If you used the install command, run bash /opt/dockpanel/scripts/update.sh on the server. If you built it yourself, see docs/plus/README.md.")}</p>
      <p className="mt-1">{t(`本面板基于 ${UPSTREAM} 修改，以 AGPL-3.0 许可开源，`, `Based on ${UPSTREAM}, modified, licensed under AGPL-3.0. `)}<a className="underline" href="https://github.com/ovexro/dockpanel" target="_blank" rel="noreferrer">{t("原项目", "Original project")}</a></p>
    </div>
  );
}
