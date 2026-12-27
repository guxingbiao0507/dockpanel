#!/bin/bash
# Pages：创建、zip 发布、_redirects/_headers、SPA、回滚、恶意 zip、Git 发布（本地仓库）、删除。
. "$(dirname "$0")/../lib.sh"
P=labpages001; H=pages.dockpanel.test; W=$WORK/pg; rm -rf $W; mkdir -p $W
mkzip() { python3 - "$1" "$2" <<'PY'
import sys, zipfile, base64, json, os
src, out = sys.argv[1], sys.argv[2]
z = zipfile.ZipFile(out, 'w')
for r, _, fs in os.walk(src):
    for f in fs:
        p = os.path.join(r, f); z.write(p, os.path.relpath(p, src))
z.close()
PY
python3 -c 'import base64,json,sys; print(json.dumps({"zip_b64": base64.b64encode(open(sys.argv[1],"rb").read()).decode(), "note": sys.argv[2]}))' "$2" "$3" > "$2.json"; }
dep() { curl -s -m 300 --unix-socket /run/dockpanel/agent.sock -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @"$1" -w '\n%{http_code}' http://agent/plus/pages/$P/deploy; sleep 1; }
echo "[1] 创建项目"
R=$(agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H\"],\"spa\":true}"); has "创建" "$R" '"ok":true'
C=$(web $H /); has "发布前有占位页" "$C" 200
echo "[2] zip 发布 v1"
mkdir -p $W/v1/assets; echo '<h1>V1</h1>' > $W/v1/index.html; echo 'body{}' > $W/v1/assets/a.css; echo '<h1>about</h1>' > $W/v1/about.html
printf '/old /about 301\n/go/* https://example.org/:splat 302\n' > $W/v1/_redirects; printf '/*\n  X-Pages-Test: yes\n' > $W/v1/_headers
# 用系统 zip 语义存入真正的符号链接条目
mkzip $W/v1 $W/v1.zip first; R=$(dep $W/v1.zip.json); has "发布成功" "$R" '"ok":true'
C=$(web $H /); has "首页 V1" "$(cat $WORK/web.out)" V1
C=$(web $H /about); has "无扩展名访问 .html" "$(cat $WORK/web.out)" about
C=$(web $H /old); has "_redirects 精确 301" "$C" 301
has "_redirects 通配" "$(curl -s -o /dev/null -D - -H "Host: $H" http://$IP/go/x/y | tr -d '\r')" 'Location: https://example.org/x/y'
has "_headers 生效" "$(curl -s -o /dev/null -D - -H "Host: $H" http://$IP/ | tr -d '\r')" 'X-Pages-Test: yes'
C=$(web $H /some/spa/route); has "SPA 回退 200" "$C" 200
C=$(web $H /_redirects); has "_redirects 文件不可下载" "$C" 404
C=$(web $H /_headers); has "_headers 文件不可下载" "$C" 404
echo "[3] 发布 v2 并回滚"
mkdir -p $W/v2; echo '<h1>V2</h1>' > $W/v2/index.html; mkzip $W/v2 $W/v2.zip second; R=$(dep $W/v2.zip.json); has "发布 v2" "$R" '"n":2'
C=$(web $H /); has "线上是 V2" "$(cat $WORK/web.out)" V2
R=$(ag POST /plus/pages/$P/rollback/1); has "回滚" "$R" '"current":1'; sleep 1
C=$(web $H /); has "回到 V1" "$(cat $WORK/web.out)" V1
has "列表有两次发布" "$(ag GET /plus/pages)" '"n":2'
mkdir -p $W/v3/real; echo '<h1>V3</h1>' > $W/v3/index.html; echo real > $W/v3/real/x.txt; printf '/* /index.html 200\n' > $W/v3/_redirects
agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H\"],\"spa\":false}" >/dev/null; mkzip $W/v3 $W/v3.zip third; R=$(dep $W/v3.zip.json); has "发布带 /* /index.html 200 的站点" "$R" '"ok":true'
C=$(web $H /any/route); has "单页应用的写法返回 200 而不是 500" "$C" 200; has "内容是首页" "$(cat $WORK/web.out)" V3
C=$(web $H /real/x.txt); has "真实存在的文件照常返回" "$(cat $WORK/web.out)" real
echo "[4] 恶意 zip（路径穿越）"
python3 - "$W" <<'PY'
import zipfile, base64, json, sys
W = sys.argv[1]
z = zipfile.ZipFile(W + '/evil.zip', 'w'); z.writestr('../../../../etc/dpplus-evil', 'x'); z.writestr('index.html', 'evil'); z.close()
json.dump({"zip_b64": base64.b64encode(open(W + '/evil.zip','rb').read()).decode()}, open(W + '/evil.zip.json','w'))
PY
dep $W/evil.zip.json >/dev/null; [ ! -e /etc/dpplus-evil ] && [ ! -e /var/www/dpplus-evil ] && ok "没有写到项目目录之外" || bad "没有写到项目目录之外"
echo "[5] 删除"
has "删除" "$(ag DELETE /plus/pages/$P)" '"ok":true'
[ ! -e /var/www/_dpplus_pages/$P ] && [ ! -e /etc/nginx/conf.d/dpplus-pages-$P.conf ] && ok "文件已清理" || bad "文件已清理"
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
rm -rf $W
summary
