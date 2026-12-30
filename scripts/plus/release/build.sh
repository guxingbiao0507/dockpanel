#!/bin/bash
# 编译并打包一个 Plus 版本：四个程序（x86_64、arm64，静态链接）、网页、源码包、校验表。
# 用法: scripts/plus/release/build.sh v2.273.4-plus.1 [输出目录]      需要 Linux/WSL 和 Docker
#   REF=提交号       打包哪个提交，默认 HEAD（没有提交的改动不会进包）
#   ARCHES="amd64"   只编译一种架构，默认两种都编
#   DPPLUS_MIRROR=cn 从国内镜像下载编译工具和依赖
set -euo pipefail
TAG="${1:-}"; REF="${REF:-HEAD}"; ARCHES="${ARCHES:-amd64 arm64}"
[[ "$TAG" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)-plus\.[0-9]+$ ]] || { echo "版本号要写成 v原版版本-plus.序号，例如 v2.273.4-plus.1" >&2; exit 2; }
BASE="${BASH_REMATCH[1]}"
ROOT=$(cd "$(dirname "$0")/../../.." && pwd); OUT="${2:-$ROOT/dist-release}/$TAG"
g() { git -c safe.directory='*' -C "$ROOT" "$@"; }
HAVE=$(g show "$REF:panel/agent/Cargo.toml" | sed -n 's/^version = "\(.*\)"/\1/p' | head -1)
[ "$HAVE" = "$BASE" ] || { echo "代码里的原版版本是 $HAVE，和 $TAG 对不上" >&2; exit 2; }
[ ! -e "$OUT" ] || { echo "$OUT 已经存在。发布过的版本不要重新打包，请换一个序号" >&2; exit 2; }
SHA=$(g rev-parse "$REF^{commit}"); mkdir -p "$OUT"
# 源码包：安装时要用里面的脚本和配置模板，同时也是 AGPL 要求提供的对应源码
g archive --format=tar --prefix=dockpanel/ "$SHA" | gzip -9n > "$OUT/dockpanel-src.tar.gz"
REG=""; [ "${DPPLUS_MIRROR:-}" = cn ] && REG="docker.m.daocloud.io/library/"
echo "[1/2] 编译网页"
docker run --rm -i -v "$OUT:/out" -v dpplus-release-npm:/root/.npm -e CN="${DPPLUS_MIRROR:-}" "${REG}node:22-bookworm-slim" bash -euo pipefail <<'IN' &
[ "$CN" = cn ] && npm config set registry https://registry.npmmirror.com
tar xzf /out/dockpanel-src.tar.gz -C /tmp; cd /tmp/dockpanel/panel/frontend
npm ci --silent --no-audit --no-fund; npm run build 2>&1 | tail -3
tar czf /out/dockpanel-frontend.tar.gz dist/
IN
WEB=$!
echo "[2/2] 编译程序：$ARCHES（第一次要十几分钟）"
docker run --rm -i -v "$OUT:/out" -v dpplus-release-cargo:/usr/local/cargo/registry -v dpplus-release-target:/target \
  -e CN="${DPPLUS_MIRROR:-}" -e ARCHES="$ARCHES" -e DPPLUS_VERSION="${TAG#v}" -e CARGO_BUILD_JOBS="${JOBS:-}" "${REG}rust:1-bookworm" bash -euo pipefail <<'IN'
[ -n "$CARGO_BUILD_JOBS" ] || unset CARGO_BUILD_JOBS
PIP=(); if [ "$CN" = cn ]; then
  PIP=(-i https://pypi.tuna.tsinghua.edu.cn/simple); export RUSTUP_DIST_SERVER=https://rsproxy.cn
  sed -i 's#http://deb.debian.org#http://mirrors.tuna.tsinghua.edu.cn#' /etc/apt/sources.list.d/debian.sources
  printf '[source.crates-io]\nreplace-with = "m"\n[source.m]\nregistry = "sparse+https://rsproxy.cn/index/"\n' > /usr/local/cargo/config.toml
fi
apt-get update -qq; apt-get install -y -qq --no-install-recommends python3-pip cmake >/dev/null
pip3 install -q --break-system-packages "${PIP[@]}" cargo-zigbuild==0.25.1 ziglang==0.15.2
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl >/dev/null 2>&1
tar xzf /out/dockpanel-src.tar.gz -C /tmp; cd /tmp/dockpanel/panel; export CARGO_TARGET_DIR=/target CARGO_TERM_COLOR=never
for a in $ARCHES; do
  case $a in amd64) t=x86_64-unknown-linux-musl ;; arm64) t=aarch64-unknown-linux-musl ;; *) echo "不认识的架构 $a"; exit 2 ;; esac
  for p in agent:dockpanel-agent:agent backend:dockpanel-api:api cli:dockpanel:cli mcp:dockpanel-mcp:mcp; do
    IFS=: read -r dir bin name <<<"$p"; echo "--- $name $a"
    cargo zigbuild --release --locked --target $t --manifest-path $dir/Cargo.toml 2>&1 | grep -vE '^\s+(Compiling|Downloaded|Downloading)' | tail -40
    install -m 755 /target/$t/release/$bin /out/dockpanel-$name-linux-$a
  done
done
IN
wait $WEB
( cd "$OUT"
  sha256sum dockpanel-* > checksums.txt
  python3 - "$TAG" "$BASE" "$SHA" <<'PY'
import datetime, hashlib, json, os, sys
tag, base, sha = sys.argv[1:]
files = [{"name": n, "size": os.path.getsize(n), "sha256": hashlib.sha256(open(n, "rb").read()).hexdigest()} for n in sorted(os.listdir(".")) if n.startswith("dockpanel-")]
json.dump({"version": tag, "upstream": base, "commit": sha, "date": datetime.date.today().isoformat(), "files": files}, open("release.json", "w"), indent=1)
PY
)
echo "完成：$OUT"; ls -lh "$OUT"
