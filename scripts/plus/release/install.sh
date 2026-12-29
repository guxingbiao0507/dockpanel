#!/usr/bin/env bash
# QuickPanel（基于 DockPanel 修改）安装 / 升级。没装过就安装，装过就升级到最新版，站点和数据保留。
#   curl -fsSL https://你的网站/install.sh -o install.sh && sudo bash install.sh
# 可选的环境变量：
#   DOCKPANEL_VERSION=v2.273.3-plus.1   装指定版本，默认最新版
#   PANEL_DOMAIN=panel.example.com      面板域名，不设会询问，可留空用 IP 访问
#   DOCKPANEL_PLUS_URL=https://…        换一个下载地址
set -euo pipefail
URL="${DOCKPANEL_PLUS_URL:-__PLUS_URL__}"; URL="${URL%/}"
ROOT="${DOCKPANEL_TEST_ROOT:-}"   # 只给测试用
DIR="$ROOT/opt/dockpanel"
say() { echo -e "\033[0;32m[+]\033[0m $*"; }
die() { echo -e "\033[0;31m[x]\033[0m $*" >&2; exit 1; }
get() { local i; for i in 1 2 3; do curl -fsSL --connect-timeout 15 --retry 2 "$1" -o "$2" && return 0; sleep 2; done; return 1; }

main() {
  [ "$(id -u)" = 0 ] || die "请用 root 运行：sudo bash install.sh"
  case "$URL" in https://*|http://127.0.0.1*|http://localhost*) ;; *) [ "${DOCKPANEL_ALLOW_HTTP:-}" = 1 ] || die "下载地址必须是 https：$URL" ;; esac
  case "$(uname -m)" in x86_64|aarch64) ;; *) die "不支持这种处理器：$(uname -m)。目前有 x86_64 和 arm64 两种。" ;; esac
  command -v systemctl >/dev/null || die "这台机器没有 systemd，装不了。"
  for c in curl tar sha256sum; do command -v $c >/dev/null || die "缺少 $c，请先用系统的包管理器安装。"; done
  local old="" new="${DOCKPANEL_VERSION:-}"
  # 上次安装中途断了（.installing 还在）时重新安装，不当成升级
  [ -x "$ROOT/usr/local/bin/dockpanel-api" ] && [ ! -e "$DIR/.installing" ] && old=$(cat "$DIR/PLUS_VERSION" 2>/dev/null || echo "没有版本记录")
  if [ -z "$old" ] && [ -d "$ROOT/www/server/panel" ] && [ "${DOCKPANEL_WITH_BT:-}" != 1 ]; then
    die "这台机器装着宝塔，两个面板会争用 80/443 端口和 nginx。请装到一台新服务器上，再用「从宝塔导入」把网站搬过去。确实要装在一起：DOCKPANEL_WITH_BT=1 bash install.sh"
  fi
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  if [ -z "$new" ]; then get "$URL/latest.txt" "$T/latest" || die "取不到最新版本号：$URL/latest.txt"; new=$(tr -d ' \r\n' < "$T/latest"); fi
  [[ "$new" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-plus\.[0-9]+$ ]] || die "版本号不对：${new:0:60}"
  if [ -n "$old" ]; then say "升级：$old → $new"; else say "安装 $new"; fi
  get "$URL/$new/checksums.txt" "$T/sums" || die "取不到 $new 的校验表，已停止，什么都没有改动。"
  get "$URL/$new/dockpanel-src.tar.gz" "$T/src.tgz" || die "下载 $new 失败，已停止，什么都没有改动。"
  local want; want=$(awk '$2=="dockpanel-src.tar.gz"{print $1}' "$T/sums")
  [ -n "$want" ] && [ "$want" = "$(sha256sum "$T/src.tgz" | cut -d' ' -f1)" ] || die "下载的文件和校验表对不上，已停止，什么都没有改动。"
  mkdir -p "$T/x"; tar xzf "$T/src.tgz" -C "$T/x" --strip-components=1 --no-same-owner
  # 以前是用 git 克隆的：收起 .git，否则下次升级会换回那个仓库里的代码
  if [ -e "$DIR/.git" ]; then mv "$DIR/.git" "$DIR/.git.before-plus-$(date +%Y%m%d%H%M%S)"; fi
  echo "$URL" > "$T/x/scripts/plus/download-url"; echo "$new" > "$T/x/PLUS_VERSION"
  # 面板把这个脚本发给新节点，节点也要从同一个地方、装同一个版本
  sed -i -e "s#^PLUS_URL=.*#PLUS_URL=\"\${DOCKPANEL_PLUS_URL:-$URL}\"#" -e "s#^PLUS_VERSION=.*#PLUS_VERSION=\"\${DOCKPANEL_VERSION:-$new}\"#" "$T/x/scripts/install-agent.sh"
  mkdir -p "$DIR"; cp -a --remove-destination "$T/x/." "$DIR/"
  export DOCKPANEL_PLUS_URL="$URL" DOCKPANEL_VERSION="$new" INSTALL_FROM_RELEASE=1 BUILD_FROM_SOURCE=0 SELF_REFRESHED=1
  rm -rf "$T"; trap - EXIT
  local rc=0
  if [ -z "$old" ]; then
    touch "$DIR/.installing"; bash "$DIR/scripts/setup.sh" || rc=$?
    if [ $rc = 0 ]; then rm -f "$DIR/.installing"; fi
    exit $rc
  fi
  bash "$DIR/scripts/update.sh" || rc=$?
  if [ $rc != 0 ]; then
    # 没升上去：版本记录改回原来的，新加的节点也继续装原来的版本
    if [[ "$old" == v* ]]; then echo "$old" > "$DIR/PLUS_VERSION"; sed -i "s#^PLUS_VERSION=.*#PLUS_VERSION=\"\${DOCKPANEL_VERSION:-$old}\"#" "$DIR/scripts/install-agent.sh"; else rm -f "$DIR/PLUS_VERSION"; fi
    echo -e "\033[0;31m[x]\033[0m 没有升级成功，原因见上面的提示。处理后重新执行即可。" >&2
  fi
  exit $rc
}
main "$@"
