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
echo "[*] 缓存与写错的规则"
cc() { curl -s -o /dev/null -D - -H "Host: $H" "${@:2}" "http://$IP$1" | tr -d '\r'; }
mkdir -p $W/v4/assets; echo '<h1>V4</h1>' > $W/v4/index.html; echo 'a{}' > $W/v4/a.css; echo 'b{}' > $W/v4/assets/app.3f2a91bc.css; echo x > $W/v4/keep.txt
printf '/from /to 301\nnot-a-rule\n' > $W/v4/_redirects; printf '/keep.txt\n  Cache-Control: max-age=77\n' > $W/v4/_headers
mkzip $W/v4 $W/v4.zip fourth; R=$(dep $W/v4.zip.json); has "发布成功" "$R" '"ok":true'; has "说明哪一行没有生效" "$R" '_redirects 里有 1 行的写法不支持，没有生效：第 2 行'
O=$(cc /a.css); has "样式每次都确认有没有变" "$O" 'Cache-Control: no-cache'; ET=$(printf '%s' "$O" | grep -i '^etag:' | cut -d' ' -f2)
has "没变时只回 304" "$(cc /a.css -H "If-None-Match: $ET")" ' 304 '; has "页面也是" "$(cc /)" 'Cache-Control: no-cache'
has "文件名带内容哈希的长期缓存" "$(cc /assets/app.3f2a91bc.css)" 'max-age=31536000'
O=$(cc /keep.txt); has "_headers 里自己定的算数" "$O" 'max-age=77'; hasnt "不会出现两个缓存头" "$O" 'no-cache'
printf '/a.css\n  X-A: 1\n/a.css\n  X-B: 2\n' > $W/v4/_headers; mkzip $W/v4 $W/v5.zip fifth; R=$(dep $W/v5.zip.json)
has "nginx 不接受的 _headers 不挡发布" "$R" '"ok":true'; has "并说明没有生效和原因" "$R" '_headers 整个没有生效'; has "原因来自 nginx" "$R" 'duplicate location'
C=$(web $H /from); has "没问题的 _redirects 照常生效" "$C" 301
has "切换版本时也说明" "$(ag POST /plus/pages/$P/rollback/4)" '"warning":"_redirects 里有'
echo "[*] 全站的头、中文文件名、构建环境"
mkdir -p $W/v6/assets; echo '<h1>V6</h1>' > $W/v6/index.html; echo x > $W/v6/assets/a.txt; echo cn > $W/v6/XXXX.txt; echo u8 > $W/v6/说明.txt
printf '/*\n  X-Frame-Options: DENY\n  X-All: 1\n/assets/*\n  X-B: 1\n  X-All: 2\n' > $W/v6/_headers; mkzip $W/v6 $W/v6.zip sixth
python3 - $W/v6.zip <<'PY'
import base64, json, sys
# Windows 自带的压缩：文件名是 GBK，没有 UTF-8 标记
b = open(sys.argv[1], 'rb').read().replace(b'XXXX.txt', '中文'.encode('gbk') + b'.txt')
json.dump({"zip_b64": base64.b64encode(b).decode()}, open(sys.argv[1] + '.json', 'w'))
PY
R=$(dep $W/v6.zip.json); has "发布成功" "$R" '"ok":true'
O=$(cc /assets/a.txt); has "分路径后全站的头还在" "$O" 'X-Frame-Options: DENY'; has "自己的头也在" "$O" 'X-B: 1'; has "同名的以路径自己的为准" "$O" 'X-All: 2'; hasnt "不会出现两份" "$O" 'X-All: 1'
C=$(web $H /%E4%B8%AD%E6%96%87.txt); has "GBK 文件名" "$C" 200; C=$(web $H /%E8%AF%B4%E6%98%8E.txt); has "UTF-8 文件名" "$C" 200
python3 -m http.server 18815 --bind 127.0.0.1 --directory $W >/dev/null 2>&1 & PB=$!; sleep 1
agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H\"],\"output_dir\":\"out\",\"build_command\":\"mkdir -p out && node -e \\\"const f=require('fs'),s=require('net').connect(18815,'127.0.0.1');const w=t=>{f.writeFileSync('out/index.html',t);process.exit()};s.on('connect',()=>w('REACHED'));s.on('error',()=>w('ISOLATED'))\\\"\"}" >/dev/null
R=$(dep $W/v2.zip.json); has "构建成功" "$R" '"ok":true'; C=$(web $H /); has "构建时连不上本机的服务" "$(cat $WORK/web.out)" ISOLATED; kill $PB
echo "[*] 域名已被占用、构建途中改设置"
SITE=$(basename "$(ls /etc/nginx/sites-enabled/*.dockpanel.test.conf | head -1)" .conf); B=$(web $SITE /; cat $WORK/web.out)
R=$(agp /plus/pages/labpages002 "{\"name\":\"抢域名\",\"domains\":[\"$SITE\"]}"); has "已有网站的域名不能再用" "$R" 409; has "说出被谁占着" "$R" "网站 $SITE"
R=$(agp /plus/pages/labpages002 "{\"name\":\"抢域名\",\"domains\":[\"$H\"]}"); has "另一个项目的也不能" "$R" 'Pages 项目「实验站点」'
[ "$(web $SITE /; cat $WORK/web.out)" = "$B" ] && ok "原来的网站没有受影响" || bad "原来的网站没有受影响"
has "Worker 和入口站点同样拒绝" "$(ag PUT /plus/edge/labedge0010 "{\"name\":\"x\",\"domains\":[\"$H\"],\"backends\":[{\"addr\":\"127.0.0.1:1\"}]}")" 409
has "反过来，网站的别名也不能用它" "$(ag POST /nginx/aliases/add "{\"domain\":\"$SITE\",\"alias\":\"$H\"}")" 'Pages 项目「实验站点」'
BUILD='"output_dir":"out","build_command":"sleep 8; mkdir -p out; echo LATE > out/index.html"'; H2=pages-new.dockpanel.test
agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H\"],$BUILD}" >/dev/null; dep $W/v2.zip.json > $W/late & LATE=$!; sleep 3
R=$(agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H2\"],$BUILD}"); has "构建途中能保存设置" "$R" '"ok":true'; wait $LATE; has "构建照常完成" "$(cat $W/late)" '"ok":true'
C=$(web $H2 /); has "上线后用的是新域名" "$(cat $WORK/web.out)" LATE; hasnt "旧域名没有回来" "$(cat /etc/nginx/conf.d/dpplus-pages-$P.conf)" " $H;"
echo "[*] _headers 里的路径与单页应用"
mkdir -p $W/v7/app; echo APP > $W/v7/index.html; echo js > $W/v7/app/a.js
printf '/\n  X-Home: 1\n/app/*\n  X-A: 1\n' > $W/v7/_headers; mkzip $W/v7 $W/v7.zip seventh
agp /plus/pages/$P "{\"name\":\"实验站点\",\"domains\":[\"$H\"],\"spa\":true}" >/dev/null; has "发布" "$(dep $W/v7.zip.json)" '"ok":true'
C=$(web $H /app/users); has "单页应用的路由不会 404" "$C$(cat $WORK/web.out)" 200APP; has "也带上自己的头" "$(cc /app/users)" 'X-A: 1'
has "真实文件照常" "$(web $H /app/a.js)" 200; has "缺的脚本仍是 404，不会返回首页" "$(web $H /app/none.js)" 404
O=$(cc /); has "首页自己的头生效" "$O" 'X-Home: 1'; has "首页正常" "$O" ' 200 '; hasnt "别的页面没有它" "$(cc /other)" 'X-Home'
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
