#!/bin/bash
# 在 builder 容器里运行。用法：build.sh agent|api|all [build|check|test] [测试过滤词]
# 源码只读挂在 /src，先同步到卷里再编译（直接在 Mac / Windows 的共享目录上编译非常慢）。
set -euo pipefail
what="${1:-all}"; mode="${2:-build}"; filter="${3:-}"
if ! command -v rsync >/dev/null; then
  [ "${DPPLUS_MIRROR:-}" = cn ] && sed -i 's#deb.debian.org#mirrors.tuna.tsinghua.edu.cn#g' /etc/apt/sources.list.d/*.sources 2>/dev/null || true
  apt-get update -qq && apt-get install -y -qq rsync cmake >/dev/null
fi
if [ "${DPPLUS_MIRROR:-}" = cn ] && [ ! -f /usr/local/cargo/config.toml ]; then
  printf '[source.crates-io]\nreplace-with = "rsproxy-sparse"\n[source.rsproxy-sparse]\nregistry = "sparse+https://rsproxy.cn/index/"\n[net]\nretry = 5\n' > /usr/local/cargo/config.toml
fi
mkdir -p /work/src
rsync -a --delete --exclude target --exclude node_modules --exclude .git --exclude dist /src/panel/ /work/src/panel/
rsync -a --delete /src/scripts/ /work/src/scripts/
rsync -a --delete --exclude book /src/docs/ /work/src/docs/
export CARGO_TARGET_DIR=/work/target CARGO_INCREMENTAL=1 CARGO_TERM_COLOR=never CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
run() { echo "== $1 ($mode)"; ( cd "/work/src/panel/$1" && case "$mode" in check) cargo check ;; test) cargo test $filter ;; *) cargo build ;; esac ) 2>&1 | grep -vE '^\s*(Compiling|Downloaded|Downloading|Checking|Fresh)' | tail -"${TAIL:-60}"; return "${PIPESTATUS[0]}"; }
case "$what" in
  agent) run agent ;;
  api|backend) run backend ;;
  all) run agent; run backend ;;
  *) echo "不认识的目标：$what（agent、api、all）"; exit 2 ;;
esac
