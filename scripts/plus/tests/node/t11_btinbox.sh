#!/bin/bash
# 宝塔迁移包的收件目录：列出、删除迁移包，以及导入用的暂存导出文件的清理。
. "$(dirname "$0")/../lib.sh"
IN=/var/backups/dockpanel/bt-import; B=dpplus-test-bundle; DUMPS=/var/backups/dockpanel/databases
mkdir -p "$IN/$B/sites/a.example" "$IN/$B/secrets" "$WORK/outside"
echo '{"schema_version":1,"sites":[{"name":"a.example"}],"databases":[],"crons":[]}' > "$IN/$B/manifest.json"
head -c 50000 /dev/urandom > "$IN/$B/sites/a.example/files.tar.gz"; echo keep > "$WORK/outside/keep.txt"
ln -sfn "$WORK/outside" "$IN/dpplus-test-link"

echo "[1] 列出"
L=$(ag GET /plus/bt/bundles | head -1)
row() { printf '%s' "$L" | python3 -c "import sys,json; b=[x for x in json.load(sys.stdin)['bundles'] if x['name']=='$1']; print(json.dumps(b[0]) if b else 'MISSING')"; }
R=$(row $B); has "迁移包在列表里" "$R" '"valid": true'; has "站点数" "$R" '"sites": 1'; has "标出含私钥" "$R" '"has_secrets": true'
python3 -c "import json,sys; sys.exit(0 if json.loads(sys.argv[1])['bytes'] >= 50000 else 1)" "$R" && ok "大小已统计" || bad "大小已统计" "$R"
has "指向外面的链接不算迁移包" "$(row dpplus-test-link)" MISSING

echo "[2] 删除只认收件目录里的目录名"
for n in '..' '../databases' 'a/b' '.hidden' '' 'dpplus-test-link'; do
  C=$(ag POST /plus/bt/bundles/remove "{\"name\":\"$n\"}" | tail -1); [ "$C" = 400 ] && ok "拒绝 [$n]" || bad "拒绝 [$n]" "HTTP $C"
done
has "不存在的 404" "$(ag POST /plus/bt/bundles/remove '{"name":"dpplus-no-such"}' | tail -1)" 404
[ -f "$WORK/outside/keep.txt" ] && [ -d "$DUMPS" ] && ok "收件目录之外的东西都还在" || bad "收件目录之外的东西都还在"
R=$(ag POST /plus/bt/bundles/remove "{\"name\":\"$B\"}"); has "删除迁移包" "$R" '"ok":true'
[ ! -e "$IN/$B" ] && ok "目录已删除" || bad "目录已删除"
has "列表里没有了" "$(L=$(ag GET /plus/bt/bundles | head -1); row $B)" MISSING

echo "[3] 暂存的导出文件"
mkdir -p "$DUMPS/dpplus_t11"; S=bt-import-20200101-000000.sql.gz
echo dump > "$DUMPS/dpplus_t11/$S"; echo real > "$DUMPS/dpplus_t11/nightly.sql.gz"
for f in nightly.sql.gz '../dpplus_t11/nightly.sql.gz' 'bt-import-x.sql.gz'; do
  C=$(ag POST /plus/bt/db-unstage "{\"target\":\"dpplus_t11\",\"filename\":\"$f\"}" | tail -1); [ "$C" = 400 ] && ok "不删不是暂存的文件 [$f]" || bad "不删不是暂存的文件 [$f]" "HTTP $C"
done
has "库名不合法 400" "$(ag POST /plus/bt/db-unstage "{\"target\":\"../x\",\"filename\":\"$S\"}" | tail -1)" 400
[ -f "$DUMPS/dpplus_t11/nightly.sql.gz" ] && ok "真正的备份还在" || bad "真正的备份还在"
has "删除暂存文件" "$(ag POST /plus/bt/db-unstage "{\"target\":\"dpplus_t11\",\"filename\":\"$S\"}")" '"removed":true'
[ ! -e "$DUMPS/dpplus_t11/$S" ] && ok "暂存文件已删除" || bad "暂存文件已删除"
has "再删一次不报错" "$(ag POST /plus/bt/db-unstage "{\"target\":\"dpplus_t11\",\"filename\":\"$S\"}")" '"removed":false'

# 收尾：只清自己建的东西
rm -f "$IN/dpplus-test-link" "$DUMPS/dpplus_t11/nightly.sql.gz"; rmdir "$DUMPS/dpplus_t11" 2>/dev/null; rm -rf "$WORK/outside"
summary
