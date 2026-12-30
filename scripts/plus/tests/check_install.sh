#!/bin/bash
# 网站上的安装脚本：在临时目录里装一个假版本，不动本机。检查校验、升级，以及各脚本是否都从 Plus 的地址下载。
set -uo pipefail
[ "$EUID" = 0 ] || { echo "要用 root 运行"; exit 2; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd); T=$(mktemp -d); trap 'kill $WEB 2>/dev/null; rm -rf "$T"' EXIT
P=0; F=0; V=v9.9.9-plus.1
ck() { if [ "$2" = 0 ]; then P=$((P+1)); echo "  PASS  $1"; else F=$((F+1)); echo "  FAIL  $1"; echo "$O" | tail -5; fi; }
W="$T/web"; mkdir -p "$W/$V" "$T/src/dockpanel/scripts/plus/release" "$T/bin"
printf '#!/bin/sh\nexit 0\n' > "$T/bin/systemctl"; chmod +x "$T/bin/systemctl"
S="$T/src/dockpanel/scripts"; cp "$ROOT/scripts/install-agent.sh" "$S/"; cp "$ROOT/scripts/plus/release/install.sh" "$S/plus/release/"
for n in setup update; do echo "echo RAN-$n \$DOCKPANEL_VERSION \$DOCKPANEL_PLUS_URL \$INSTALL_FROM_RELEASE \$SELF_REFRESHED" > "$S/$n.sh"; done
tar czf "$W/$V/dockpanel-src.tar.gz" -C "$T/src" dockpanel; (cd "$W/$V" && sha256sum dockpanel-src.tar.gz > checksums.txt); echo $V > "$W/latest.txt"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
python3 -m http.server -d "$W" --bind 127.0.0.1 $PORT >/dev/null 2>&1 & WEB=$!; U="http://127.0.0.1:$PORT"
for i in $(seq 20); do curl -fs "$U/latest.txt" >/dev/null && break; sleep .2; done
go() { O=$(env PATH="$T/bin:$PATH" DOCKPANEL_TEST_ROOT="$T/$R" DOCKPANEL_PLUS_URL="$U" "$@" timeout 60 bash "$ROOT/scripts/plus/release/install.sh" 2>&1); RC=$?; }
R=a; go A=1; D="$T/a/opt/dockpanel"
[ $RC = 0 ] && grep -q "RAN-setup $V $U 1 1" <<<"$O"; ck "没装过：校验后执行安装" $?
[ "$(cat "$D/scripts/plus/download-url")" = "$U" ] && [ "$(cat "$D/PLUS_VERSION")" = $V ]; ck "记下下载地址和版本" $?
grep -qF "PLUS_URL=\"\${DOCKPANEL_PLUS_URL:-$U}\"" "$D/scripts/install-agent.sh" && grep -qF "PLUS_VERSION=\"\${DOCKPANEL_VERSION:-$V}\"" "$D/scripts/install-agent.sh" && bash -n "$D/scripts/install-agent.sh"; ck "发给节点的脚本填好了地址和版本" $?
mkdir -p "$T/a/usr/local/bin" "$D/.git"; printf '#!/bin/sh\n' > "$T/a/usr/local/bin/dockpanel-api"; chmod +x "$T/a/usr/local/bin/dockpanel-api"; echo mine > "$D/keep-me"
go A=1; [ $RC = 0 ] && grep -q "RAN-update $V" <<<"$O" && [ "$(cat "$D/keep-me")" = mine ]; ck "装过：改为升级，别的文件不动" $?
# 升级失败、安装中断：另做一个版本，它的 update.sh 会失败
V2=v9.9.9-plus.2; mkdir -p "$W/$V2"; echo 'exit 3' > "$S/update.sh"; echo 'echo RAN-setup; exit 4' > "$S/setup.sh"; tar czf "$W/$V2/dockpanel-src.tar.gz" -C "$T/src" dockpanel; (cd "$W/$V2" && sha256sum dockpanel-src.tar.gz > checksums.txt)
go DOCKPANEL_VERSION=$V2; [ $RC = 3 ] && [ "$(cat "$D/PLUS_VERSION")" = $V ] && grep -qF "PLUS_VERSION=\"\${DOCKPANEL_VERSION:-$V}\"" "$D/scripts/install-agent.sh"; ck "升级失败：版本记录改回原来的" $?
# 面板里点升级时，只能从这份记录里知道为什么没开始
J="$T/a/var/lib/dockpanel/last-panel-update.json"; said() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(not (d["ok"] is False and d["stage"]=="download" and d["target_version"]==sys.argv[2] and sys.argv[3] in d["detail"]))' "$J" "$@"; }
[ ! -e "$J" ]; ck "交给 update.sh 之后由它自己记录" $?
go DOCKPANEL_VERSION=v8.8.8-plus.1; [ $RC != 0 ] && said v8.8.8-plus.1 '取不到'; ck "升级没开始就停下：记下原因" $?
cp -r "$W/$V" "$W/v7.7.7-plus.1"; echo x >> "$W/v7.7.7-plus.1/dockpanel-src.tar.gz"; go DOCKPANEL_VERSION=v7.7.7-plus.1; [ $RC != 0 ] && said v7.7.7-plus.1 '对不上' && [ "$(cat "$D/PLUS_VERSION")" = $V ]; ck "升级包和校验表对不上：记下原因，版本不变" $?
printf 'not a tar' > "$W/v7.7.7-plus.1/dockpanel-src.tar.gz"; (cd "$W/v7.7.7-plus.1" && sha256sum dockpanel-src.tar.gz > checksums.txt); go DOCKPANEL_VERSION=v7.7.7-plus.1; [ $RC != 0 ] && said v7.7.7-plus.1 '出错'; ck "升级包解不开：记下原因" $?
R=e; go DOCKPANEL_VERSION=$V2; r1=$RC; mkdir -p "$T/e/usr/local/bin"; cp "$T/a/usr/local/bin/dockpanel-api" "$T/e/usr/local/bin/"; go DOCKPANEL_VERSION=$V2; [ $r1 = 4 ] && [ $RC = 4 ] && grep -q RAN-setup <<<"$O"; ck "安装中断后重新执行：继续安装，不当成升级" $?
[ ! -e "$D/.git" ] && ls -d "$D"/.git.before-plus-* >/dev/null; ck "以前克隆的 .git 收起来，没有删" $?
R=b; mkdir -p "$T/b/www/server/panel"; go A=1; [ $RC != 0 ] && grep -q '装着宝塔' <<<"$O" && [ ! -e "$T/b/opt" ]; ck "装着宝塔时停下，什么都没改" $?
R=c; go DOCKPANEL_VERSION='v1; rm'; [ $RC != 0 ] && grep -q '版本号不对' <<<"$O"; ck "版本号格式不对时停下" $?
go DOCKPANEL_VERSION=v8.8.8-plus.1; [ $RC != 0 ] && [ ! -e "$T/c/opt" ] && [ ! -e "$T/c/var" ]; ck "没有这个版本时停下，什么都没改" $?
go DOCKPANEL_PLUS_URL=http://example.invalid/dl; [ $RC != 0 ] && grep -q '必须是 https' <<<"$O"; ck "不接受不加密的下载地址" $?
echo tampered >> "$W/$V/dockpanel-src.tar.gz"; go A=1; [ $RC != 0 ] && grep -q '对不上' <<<"$O" && [ ! -e "$T/c/opt" ]; ck "文件被改过时停下，什么都没改" $?
: > "$W/$V/checksums.txt"; go A=1; [ $RC != 0 ] && [ ! -e "$T/c/opt" ]; ck "校验表是空的也停下" $?
# 真的 update.sh：记着下载地址时转给安装脚本，没有时仍然拒绝
mkdir -p "$T/u/scripts/plus/release"; cp "$ROOT/scripts/update.sh" "$T/u/scripts/"; echo 'echo HANDED $DOCKPANEL_PLUS_URL' > "$T/u/scripts/plus/release/install.sh"; echo "$U" > "$T/u/scripts/plus/download-url"
O=$(env DOCKPANEL_UPDATE_DETACHED=1 DOCKPANEL_STATE_DIR="$T/state" INSTALL_FROM_RELEASE=1 timeout 60 bash "$T/u/scripts/update.sh" 2>&1); grep -q "HANDED $U" <<<"$O"; ck "update.sh 从 Plus 的地址升级" $?
# 真的 setup.sh：只取下载那一段
sed -n '/^download_binaries() {/,/^}/p' "$ROOT/scripts/setup.sh" > "$T/dl.sh"
dl() { O=$(env "$@" bash -c 'set -euo pipefail; header(){ :; }; log(){ echo "$*"; }; warn(){ echo "$*"; }; error(){ echo "$*"; }; latest_release_tag(){ echo v0.0.1; }; dp_fetch(){ echo "FETCH $1"; return 1; }; fetch_asset(){ echo "ASSET $BASE_URL"; exit 7; }; systemctl(){ :; }; DL_ARCH=amd64; AGENT_BIN=x; GITHUB_REPO="${DOCKPANEL_GITHUB_REPO:-ovexro/dockpanel}"; . "$0"; download_binaries' "$T/dl.sh" 2>&1); RC=$?; }
dl PLUS_URL= ; [ $RC = 1 ] && grep -q '没有 Plus 功能的原版' <<<"$O"; ck "setup.sh 没有下载地址时不装成原版" $?
dl PLUS_URL="$U" DOCKPANEL_VERSION=$V; [ $RC = 1 ] && grep -q '取不到校验表' <<<"$O" && ! grep -q ASSET <<<"$O"; ck "setup.sh 取不到校验表时不下载程序" $?
dl PLUS_URL= DOCKPANEL_GITHUB_REPO=ovexro/dockpanel; grep -q 'ASSET https://github.com/ovexro/dockpanel/releases/download/v0.0.1' <<<"$O"; ck "明确指定仓库时仍可装原版（开发环境用）" $?
echo; echo "== $P passed, $F failed"; [ $F = 0 ]
