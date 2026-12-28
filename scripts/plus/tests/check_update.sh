#!/bin/bash
# scripts/update.sh 在 Plus 版上：不下载原版程序，拉取代码时跟着当前分支。用临时目录里的副本跑，不动本机的面板。
set -uo pipefail
[ "$EUID" = 0 ] || { echo "要用 root 运行（update.sh 自己的要求）"; exit 2; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
P=0; F=0
ck() { if [ "$2" = 0 ]; then P=$((P+1)); echo "  PASS  $1"; else F=$((F+1)); echo "  FAIL  $1"; fi; }
mkdir -p "$T/repo/scripts" "$T/bin"; cp "$ROOT/scripts/update.sh" "$T/repo/scripts/"
# 会联网或动到系统的命令一律换成假的：被调用就记下来
for c in curl systemctl systemd-run nginx docker pg_dump install apt-get dnf; do printf '#!/bin/sh\necho "%s $*" >> "%s/called"\nexit 1\n' $c "$T" > "$T/bin/$c"; done; chmod +x "$T"/bin/*
go() { rm -f "$T/called"; O=$(env PATH="$T/bin:$PATH" DOCKPANEL_UPDATE_DETACHED=1 DOCKPANEL_STATE_DIR="$T/state" "$@" timeout 60 bash "$T/repo/scripts/update.sh" 2>&1); RC=$?; }
go INSTALL_FROM_RELEASE=1 DOCKPANEL_VERSION=v9.9.9
[ $RC != 0 ] && grep -q 'Plus 功能会全部消失' <<<"$O"; ck "面板式调用：拒绝并说明" $?
[ ! -e "$T/called" ]; ck "拒绝之前没有下载，也没有停服务" $?
grep -q '"ok":false' "$T/state/last-panel-update.json"; ck "留下失败的结论" $?
go FOO=1
[ $RC != 0 ] && grep -q 'Plus 功能会全部消失' <<<"$O"; ck "没有源码时自动改成下载：同样拒绝" $?
# 拉取代码：把那一段单独取出来，对着本地的仓库跑
git init -q "$T/up"; g() { git -C "$1" -c user.name=t -c user.email=t@example.invalid "${@:2}"; }
g "$T/up" checkout -q -b main; echo upstream > "$T/up/who"; g "$T/up" add who; g "$T/up" commit -qm 1
g "$T/up" checkout -q -b plus; echo plus > "$T/up/who"; g "$T/up" commit -qam 2
git clone -q -b plus "$T/up" "$T/clone"; echo plus-new > "$T/up/who"; g "$T/up" commit -qam 3
awk '/^if \[ -d "\$REPO_DIR\/.git" \]; then/{on=1} on{print} on&&/^fi/{exit}' "$ROOT/scripts/update.sh" > "$T/sync.sh"
sync() { env REPO_DIR="$T/clone" bash -c 'set -euo pipefail; log() { :; }; . "$0"' "$T/sync.sh" >/dev/null 2>&1; }
sync; [ "$(cat "$T/clone/who")" = plus-new ]; ck "跟着 plus 分支更新，没有换成 main" $?
g "$T/clone" checkout -q --detach; echo plus-newer > "$T/up/who"; g "$T/up" commit -qam 4
sync; [ "$(cat "$T/clone/who")" = plus-newer ]; ck "不在任何分支上时也用 plus" $?
echo; echo "== $P passed, $F failed"; [ $F = 0 ]
