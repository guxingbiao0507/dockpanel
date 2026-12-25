#!/bin/bash
# 在 web 容器里运行。用法：build-web.sh [build|check]   check 只做类型检查。
set -euo pipefail
mode="${1:-build}"
if ! command -v rsync >/dev/null; then
  [ "${DPPLUS_MIRROR:-}" = cn ] && sed -i 's#deb.debian.org#mirrors.tuna.tsinghua.edu.cn#g' /etc/apt/sources.list.d/*.sources 2>/dev/null || true
  apt-get update -qq && apt-get install -y -qq rsync >/dev/null
fi
[ "${DPPLUS_MIRROR:-}" = cn ] && export npm_config_registry=https://registry.npmmirror.com
mkdir -p /work/frontend /work/scripts
rsync -a --delete --exclude node_modules --exclude dist /src/panel/frontend/ /work/frontend/
cp /src/scripts/install-agent.sh /work/scripts/ 2>/dev/null || true
cd /work/frontend
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.stamp ]; then npm ci --no-audit --no-fund 2>&1 | tail -3; touch node_modules/.stamp; fi
echo "== 类型检查"; npx tsc --noEmit 2>&1 | tail -"${TAIL:-40}"
if [ "$mode" = build ]; then echo "== 打包"; npx vite build 2>&1 | tail -6; fi
