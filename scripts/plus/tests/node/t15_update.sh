#!/bin/bash
# 节点程序的升级：真的走一遍下载、校验、换上、重启、退回。会重启代理程序。
# 本机的仿真下载网站提供的“新版本”就是现在这个程序，它报的版本号对不上，所以一定会走到退回那一步。
. "$(dirname "$0")/../lib.sh"
BIN=/usr/local/bin/dockpanel-agent; RES=/var/lib/dockpanel/last-agent-update.json; UP=/opt/dockpanel/scripts/update.sh; W=$WORK/t15; V=v99.0.0-plus.1
for i in $(seq 100); do [ -n "$(systemctl list-units --plain --no-legend --state=active 'dockpanel-agent-update-*')" ] || break; sleep 1; done
rm -rf "$W"; mkdir -p "$W/$V" "$W/v99.0.0-plus.2"
case $(uname -m) in aarch64) A=arm64 ;; *) A=amd64 ;; esac; F=dockpanel-agent-linux-$A
[ -e $RES ] && cp -a $RES "$W/result"
# 这台机器上如果还装着面板，代理程序会改用面板的升级脚本：测试期间把它挪开
[ -e $UP ] && [ -e /usr/local/bin/dockpanel-api ] && mv $UP $UP.t15
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
python3 -m http.server -d "$W" --bind 127.0.0.1 $PORT >/dev/null 2>&1 & WEB=$!; U=http://127.0.0.1:$PORT
back() { kill $WEB 2>/dev/null; [ -e $UP.t15 ] && mv $UP.t15 $UP; if [ -e "$W/result" ]; then cp -a "$W/result" $RES; else rm -f $RES; fi; rm -rf "$W"; }
trap back EXIT
cp $BIN "$W/$V/$F"; (cd "$W/$V" && sha256sum $F > checksums.txt); cp $BIN "$W/v99.0.0-plus.2/$F"; echo "0000  $F" > "$W/v99.0.0-plus.2/checksums.txt"
SUM=$(sha256sum < $BIN); UNIT=$(sha256sum < /etc/systemd/system/dockpanel-agent.service 2>/dev/null); NOW=$(ag GET /health | head -1); PID=$(systemctl show -p MainPID --value dockpanel-agent)
go() { ag POST /panel/update "{\"target_version\":\"$1\"${2:+,\"plus_url\":\"$2\"}}"; }
settle() { S=; for i in $(seq ${1:-20}); do sleep 1; S=$(ag GET /panel/update/status); grep -q '"failed"\|"succeeded"' <<<"$S" && return; done; }

echo "[1] 不该收的"
has "原版的版本号" "$(go v9.9.9 $U)" "Plus 功能全部消失"; has "没给下载地址" "$(go $V)" "Plus 功能全部消失"
has "不加密的下载地址" "$(go $V http://a.example.invalid/dl)" "必须是 https"; has "版本号里夹别的东西" "$(go 'v99.0.0-plus.1/../x' $U)" 400
echo "[2] 校验"
has "开始" "$(go v99.0.0-plus.2 $U)" '"accepted":true'; settle; has "和校验表对不上：不装，说明在哪一步" "$S" "stage verify"
has "没有这个版本" "$(go v99.0.0-plus.3 $U)" '"accepted":true'; settle 40; has "说明下载失败" "$S" "stage download"
[ "$(systemctl show -p MainPID --value dockpanel-agent)" = "$PID" ] && ok "这两次都没有重启" || bad "这两次都没有重启"
MODE=$(stat -c %a /var/lib/dockpanel); [ $((8#$MODE & 8#11)) = 9 ] && ok "升级脚本没有把数据目录关上" || bad "升级脚本没有把数据目录关上" "$MODE"
echo "[3] 起来的不是要的版本：退回"
has "开始" "$(go $V $U)" '"accepted":true'; has "同时只能有一次" "$(go $V $U)" 409
for i in $(seq 30); do [ "$(systemctl show -p MainPID --value dockpanel-agent)" != "$PID" ] && [[ "$(ag GET /health)" == *200* ]] && break; sleep 1; done
has "代理程序重启后，上一次没收尾也不能再开始" "$(go $V $U)" 409; settle 110
has "退回并说明" "$S" "stage rollback"; MODE=$(stat -c %a /var/lib/dockpanel); [ $((8#$MODE & 8#11)) = 9 ] && ok "升级后 nginx 还进得去数据目录" || bad "升级后 nginx 还进得去数据目录" "$MODE"
has "说明现在运行的版本" "$S" "restored, agent reports"
[ "$(systemctl show -p MainPID --value dockpanel-agent)" != "$PID" ] && ok "确实换上重启过" || bad "确实换上重启过"
[ "$(sha256sum < $BIN)" = "$SUM" ] && [ "$(ag GET /health | head -1)" = "$NOW" ] && ok "程序和版本是原来的" || bad "程序和版本是原来的"
[ "$(sha256sum < /etc/systemd/system/dockpanel-agent.service 2>/dev/null)" = "$UNIT" ] && ok "服务配置是原来的" || bad "服务配置是原来的"
[ -z "$(ls -d /var/lib/dockpanel/agent-update-* /usr/local/bin/.dockpanel-agent.new.* $BIN.bak 2>/dev/null)" ] && ok "没有留下临时文件" || bad "没有留下临时文件" "$(ls -d /var/lib/dockpanel/agent-update-* $BIN.bak 2>/dev/null)"
summary
