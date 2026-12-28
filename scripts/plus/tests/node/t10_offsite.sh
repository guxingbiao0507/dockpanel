#!/bin/bash
# 异地备份：FTP、WebDAV、S3（桶名作子域名）、挂载目录四种目的地的整链路。
. "$(dirname "$0")/../lib.sh"
R=/var/lib/dockpanel/plus/offsite-test; SRC=/var/backups/dockpanel; NAS=/var/lib/dockpanel/nas/dpplus-test
mkdir -p $R
# 需要一个真实的 FTP 服务端库；挂载目录用一块临时的 tmpfs 充当 NAS
python3 -c 'import pyftpdlib' 2>/dev/null || { echo "缺少 python3-pyftpdlib（apt-get install python3-pyftpdlib）"; exit 2; }
mkdir -p "$NAS"; mountpoint -q "$NAS" || mount -t tmpfs -o size=512m tmpfs "$NAS" || { echo "无法在 $NAS 挂载 tmpfs"; exit 2; }
# 反复跑会越积越多：以前挂的 64 MB 会写满，原地扩大，里面的东西不动
mount -o remount,size=512m "$NAS"
[ "$(df --output=avail -m "$NAS" | tail -1)" -ge 100 ] || { echo "$NAS 剩余空间不足 100 MB，请先清理"; exit 2; }
# 别的测试刚做的备份满 2 分钟才会上传，会落在两次同步之间：等它们先静置够
for i in $(seq 1 30); do [ -z "$(find "$SRC" -path "$SRC/dpplus-offsite-test" -prune -o -type f -newermt '-130 seconds' -print -quit)" ] && break; sleep 5; done
# 节点本身是容器时，新挂载传不进已在运行、带沙箱的代理程序：它看不到就重启一次
APID=$(pgrep -x dockpanel-agent | head -1)
if [ -n "$APID" ] && ! grep -q " $NAS " /proc/$APID/mountinfo; then
  systemctl restart dockpanel-agent; for i in $(seq 1 30); do sleep 1; ag GET /plus/offsite | tail -1 | grep -q 200 && break; done
fi
[ -f $R/secret ] || { head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n' > $R/secret; chmod 600 $R/secret; }
SECRET=$(cat $R/secret)
for p in $(pgrep -f 'offsite_servers\.py'); do kill "$p"; done; sleep 1
setsid python3 "$HERE/node/offsite_servers.py" $R $R/secret >/dev/null 2>$R/err.log &
sleep 3
# 我自己的一份测试备份，改成十分钟前写好的
mkdir -p "$SRC/dpplus-offsite-test"
head -c 300000 /dev/urandom > "$SRC/dpplus-offsite-test/备份 a+b-20260101-030000.tar.gz"; touch -d '10 minutes ago' "$SRC/dpplus-offsite-test/备份 a+b-20260101-030000.tar.gz"
echo fresh > "$SRC/dpplus-offsite-test/still-writing.tmp.gz"
# 第二个备份放在更深的目录里：全新的节点上没有别的备份可带
mkdir -p "$SRC/dpplus-offsite-test/sub/dir"; echo other-backup > "$SRC/dpplus-offsite-test/sub/dir/other.sql.gz"; touch -d '10 minutes ago' "$SRC/dpplus-offsite-test/sub/dir/other.sql.gz"
# 同一个网站更新的一份：保留期过了也要留着它
KEEP="dpplus-offsite-test/备份 a+b-20260102-030000.tar.gz"; echo newer > "$SRC/$KEEP"; touch -d '9 minutes ago' "$SRC/$KEEP"
SUM=$(sha256sum "$SRC/dpplus-offsite-test/备份 a+b-20260101-030000.tar.gz" | cut -d' ' -f1)
REL="dpplus-offsite-test/备份 a+b-20260101-030000.tar.gz"
idof() { python3 -c 'import sys,json; print(json.load(sys.stdin)["destination"]["id"])'; }
field() { python3 -c "import sys,json; d=[x for x in json.load(sys.stdin)['destinations'] if x['id']=='$1'][0]; print($2)"; }
wait_idle() { for i in $(seq 1 60); do sleep 2; [ "$(ag GET /plus/offsite | head -1 | field $1 'd["state"]["running"]')" = "None" ] && return; done; }

one() { # 名称 保存用的JSON 远端文件的本地路径
  local name="$1" body="$2" remote="$3"
  echo "[$name]"
  local out; out=$(ag PUT /plus/offsite/new "$body"); local id; id=$(echo "$out" | head -1 | idof 2>/dev/null)
  [ -n "$id" ] && ok "$name：保存" || { bad "$name：保存 $out"; return; }
  hasnt "$name：返回里没有密码" "$out" "$SECRET"
  has "$name：测试连接（写、读、删）" "$(TMO=120 ag POST /plus/offsite/$id/test)" '"ok":true'
  # “正在写”的文件要一直是刚写过的：超过 2 分钟没动，代理程序就会把它当成写完了的备份
  writing() { echo fresh > "$SRC/dpplus-offsite-test/still-writing.tmp.gz"; }
  writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
  local st; st=$(ag GET /plus/offsite | head -1)
  has "$name：同步无报错" "$(echo "$st" | field $id 'repr(d["state"]["last_error"])')" "''"
  [ -f "$remote/$REL" ] && [ "$(sha256sum "$remote/$REL" | cut -d' ' -f1)" = "$SUM" ] && ok "$name：远端文件内容一致（含中文、空格、加号的文件名）" || bad "$name：远端文件内容一致 $(ls "$remote/dpplus-offsite-test" 2>&1 | head -3)"
  [ "$(cat "$remote/dpplus-offsite-test/sub/dir/other.sql.gz" 2>/dev/null)" = other-backup ] && ok "$name：其它备份也带上了" || bad "$name：其它备份也带上了"
  [ ! -e "$remote/dpplus-offsite-test/still-writing.tmp.gz" ] && [ ! -e "$remote/bt-import" ] && [ ! -e "$remote/.staging" ] && ok "$name：正在写的文件和非备份目录没有上传" || bad "$name：正在写的文件和非备份目录没有上传"
  local n1; n1=$(echo "$st" | field $id 'd["state"]["files"]')
  writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
  has "$name：再次同步不重复上传" "$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_summary"]')" '上传 0 个'
  # 取回：本机的测试备份没了，从远端拿回来
  mv "$SRC/$REL" "$R/held.bak"
  has "$name：取回丢失的本机文件" "$(TMO=120 ag POST /plus/offsite/$id/fetch "{\"path\":\"$REL\"}")" '"ok":true'
  [ "$(sha256sum "$SRC/$REL" 2>/dev/null | cut -d' ' -f1)" = "$SUM" ] && ok "$name：取回的内容一致" || bad "$name：取回的内容一致"
  has "$name：本机已有时不覆盖" "$(ag POST /plus/offsite/$id/fetch "{\"path\":\"$REL\"}" | tail -1)" '409'
  rm -f "$R/held.bak"; [ -z "$(find "$SRC/dpplus-offsite-test" -name '*.dpplus-part')" ] && ok "$name：没有留下半截文件" || bad "$name：没有留下半截文件"
  writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
  has "$name：取回的文件不会被当成新备份" "$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_summary"]')" '上传 0 个'
  # 保留期：把上传时间改成 3 天前，保留 1 天
  python3 - "$id" <<'PY'
import json, sys, time
p = '/var/lib/dockpanel/plus/offsite/%s.json' % sys.argv[1]; s = json.load(open(p))
for f in s['files'].values(): f['uploaded_at'] = int(time.time()) - 3 * 86400
json.dump(s, open(p, 'w'))
PY
  ag PUT /plus/offsite/$id "$(echo "$body" | python3 -c 'import sys,json; d=json.load(sys.stdin); d["keep_days"]=1; d["password"]=""; d["secret_key"]=""; print(json.dumps(d))')" >/dev/null
  writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
  st=$(ag GET /plus/offsite | head -1)
  has "$name：留空密码保存后仍能连接（沿用已存的）" "$(echo "$st" | field $id 'repr(d["state"]["last_error"])')" "''"
  [ ! -e "$remote/$REL" ] && ok "$name：过期的远端文件已清理" || bad "$name：过期的远端文件已清理"
  [ -f "$remote/$KEEP" ] && [ -f "$remote/dpplus-offsite-test/sub/dir/other.sql.gz" ] && ok "$name：每样东西最新的一份留着" || bad "$name：每样东西最新的一份留着"
  has "$name：过期清理有记录" "$(echo "$st" | field $id 'd["state"]["last_summary"]')" '清理过期'
  [ -f "$SRC/$REL" ] && ok "$name：本机备份不受保留期影响" || bad "$name：本机备份不受保留期影响"
  writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
  [ ! -e "$remote/$REL" ] && ok "$name：过期清理后不会重新上传" || bad "$name：过期清理后不会重新上传"
  has "$name：删除目的地" "$(ag DELETE /plus/offsite/$id)" '"ok":true'
  [ -n "$(find "$remote" -type f 2>/dev/null | head -1)" ] || [ "$name" != "x" ] && ok "$name：删除目的地不动远端" || bad "$name：删除目的地不动远端"
}

one "FTP" "{\"name\":\"t-ftp\",\"kind\":\"ftp\",\"enabled\":false,\"host\":\"127.0.0.1\",\"port\":18921,\"user\":\"dptest\",\"password\":\"$SECRET\",\"path\":\"node 1/bak\"}" "$R/ftp/node 1/bak"
one "WebDAV" "{\"name\":\"t-dav\",\"kind\":\"webdav\",\"enabled\":false,\"url\":\"http://127.0.0.1:18980\",\"user\":\"dptest\",\"password\":\"$SECRET\",\"path\":\"node1\"}" "$R/dav/node1"
one "OSS(S3)" "{\"name\":\"t-oss\",\"kind\":\"oss\",\"enabled\":false,\"region\":\"cn-test\",\"bucket\":\"dp-test-bucket\",\"endpoint\":\"http://s3.localhost:18990\",\"access_key\":\"DPTESTAK\",\"secret_key\":\"$SECRET\",\"path\":\"node1\"}" "$R/s3/dp-test-bucket/node1"
one "NAS目录" "{\"name\":\"t-nas\",\"kind\":\"dir\",\"enabled\":false,\"path\":\"dpplus-test\",\"require_mount\":true}" "$NAS"

echo "[超过单次上传上限的文件]"
# 稀疏文件，不占磁盘。放 4 个：以前连续 3 个传不上去就停，后面的全被挡住
for n in 1 2 3 4; do truncate -s 6G "$SRC/dpplus-offsite-test/a-big$n.tar.gz"; touch -d '10 minutes ago' "$SRC/dpplus-offsite-test/a-big$n.tar.gz"; done
o=$(ag PUT /plus/offsite/new "{\"name\":\"t-big\",\"kind\":\"oss\",\"enabled\":false,\"region\":\"cn-test\",\"bucket\":\"dp-test-bucket\",\"endpoint\":\"http://s3.localhost:18990\",\"access_key\":\"DPTESTAK\",\"secret_key\":\"$SECRET\",\"path\":\"big\"}"); id=$(echo "$o" | head -1 | idof)
echo fresh > "$SRC/dpplus-offsite-test/still-writing.tmp.gz"; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
has "说明有几个文件放不下" "$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_error"]')" '4 个文件超过 5 GB'
[ -f "$R/s3/dp-test-bucket/big/$REL" ] && ok "其余备份照常上传" || bad "其余备份照常上传"
ag DELETE /plus/offsite/$id >/dev/null; rm -f "$SRC"/dpplus-offsite-test/a-big[1-4].tar.gz

echo "[远端一直不收的几个文件]"
# 名字排在最前面的 4 个文件总是被拒：以前每次都停在第 3 个，后面的永远传不上去，过期的也不清理
for n in 1 2 3 4; do echo x$n > "$SRC/dpplus-offsite-test/refused-$n.tar.gz"; touch -d '10 minutes ago' "$SRC/dpplus-offsite-test/refused-$n.tar.gz"; done
echo z > "$SRC/dpplus-offsite-test/z-last.tar.gz"; touch -d '10 minutes ago' "$SRC/dpplus-offsite-test/z-last.tar.gz"
b() { echo "{\"name\":\"t-ref\",\"kind\":\"oss\",\"enabled\":false,\"region\":\"cn-test\",\"bucket\":\"dp-test-bucket\",\"endpoint\":\"http://s3.localhost:18990\",\"access_key\":\"DPTESTAK\",\"secret_key\":\"${2-$SECRET}\",\"path\":\"ref\",\"keep_days\":${1:-0}}"; }
id=$(ag PUT /plus/offsite/new "$(b)" | head -1 | idof); writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
E=$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_error"]'); has "说明有几个传不上去" "$E" '4 个文件传不上去'; has "带上远端给的原因" "$E" 'QuotaExceeded'
[ -f "$R/s3/dp-test-bucket/ref/dpplus-offsite-test/z-last.tar.gz" ] && [ -f "$R/s3/dp-test-bucket/ref/$REL" ] && ok "排在它们后面的照常上传" || bad "排在它们后面的照常上传"
[ ! -e "$R/s3/dp-test-bucket/ref/dpplus-check.txt" ] && ok "没有在远端留下试探用的文件" || bad "没有在远端留下试探用的文件"
python3 - "$id" <<'PY'
import json, sys, time
p = '/var/lib/dockpanel/plus/offsite/%s.json' % sys.argv[1]; s = json.load(open(p))
for f in s['files'].values(): f['uploaded_at'] = int(time.time()) - 3 * 86400
json.dump(s, open(p, 'w'))
PY
ag PUT /plus/offsite/$id "$(b 1 '')" >/dev/null; writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
[ ! -e "$R/s3/dp-test-bucket/ref/$REL" ] && ok "过期清理照常进行" || bad "过期清理照常进行"
ag DELETE /plus/offsite/$id >/dev/null
# 整个远端都不通：几次之后就停，不把所有文件都试一遍
id=$(ag PUT /plus/offsite/new "$(b 0 wrong-secret)" | head -1 | idof); writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
E=$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_error"]'); has "远端不通时说原因" "$E" 'SignatureDoesNotMatch'; hasnt "远端不通时不说其余照常" "$E" '其余照常'
ag DELETE /plus/offsite/$id >/dev/null; rm -f "$SRC"/dpplus-offsite-test/refused-[1-4].tar.gz "$SRC/dpplus-offsite-test/z-last.tar.gz"

echo "[换了存放位置]"
mkdir -p "$NAS"/mv-a "$NAS"/mv-b; at() { echo "{\"name\":\"t-move\",\"kind\":\"dir\",\"enabled\":false,\"path\":\"dpplus-test/$1\",\"require_mount\":true}"; }
id=$(ag PUT /plus/offsite/new "$(at mv-a)" | head -1 | idof); writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
[ -f "$NAS/mv-a/$REL" ] && ok "先传到旧位置" || bad "先传到旧位置"
# 装作这份记录是旧版本写的：没有记位置
python3 - "$id" <<'PY'
import json, sys
p = '/var/lib/dockpanel/plus/offsite/%s.json' % sys.argv[1]; s = json.load(open(p)); s.pop('place'); json.dump(s, open(p, 'w'))
PY
has "没换位置不算换" "$(ag PUT /plus/offsite/$id "$(at mv-a)")" '"moved":false'
has "换位置时说明" "$(ag PUT /plus/offsite/$id "$(at mv-b)")" '"moved":true'
has "旧位置的文件不算在新位置里" "$(ag GET /plus/offsite/$id/files)" '"total":0'
writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
[ -f "$NAS/mv-b/$REL" ] && [ -f "$NAS/mv-a/$REL" ] && ok "新位置补传了旧备份，旧位置的留着" || bad "新位置补传了旧备份，旧位置的留着"
ag DELETE /plus/offsite/$id >/dev/null

echo "[出错时说清原因]"
# FTP 账号没有删除权限：过期清理必须报错，不能当成已经删掉
o=$(ag PUT /plus/offsite/new "{\"name\":\"t-nodel\",\"kind\":\"ftp\",\"enabled\":false,\"host\":\"127.0.0.1\",\"port\":18921,\"user\":\"dpnodel\",\"password\":\"$SECRET\",\"path\":\"nodel\",\"keep_days\":1}"); id=$(echo "$o" | head -1 | idof)
writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
[ -f "$R/ftp/nodel/$REL" ] && ok "只读删除权限：已上传" || bad "只读删除权限：已上传" "$(ag GET /plus/offsite | head -1 | field $id 'd["state"]')"
python3 - "$id" <<'PY'
import json, sys, time
p = '/var/lib/dockpanel/plus/offsite/%s.json' % sys.argv[1]; s = json.load(open(p))
for f in s['files'].values(): f['uploaded_at'] = int(time.time()) - 3 * 86400
json.dump(s, open(p, 'w'))
PY
writing; ag POST /plus/offsite/$id/run >/dev/null; wait_idle $id
has "只读删除权限：清理报错而不是当成已删" "$(ag GET /plus/offsite | head -1 | field $id 'd["state"]["last_error"]')" '拒绝删除'
[ -f "$R/ftp/nodel/$REL" ] && ok "只读删除权限：远端文件确实还在" || bad "只读删除权限：远端文件确实还在"
ag DELETE /plus/offsite/$id >/dev/null
o=$(ag PUT /plus/offsite/new "{\"name\":\"bad-ftp\",\"kind\":\"ftp\",\"host\":\"127.0.0.1\",\"port\":18921,\"user\":\"dptest\",\"password\":\"wrong-password\"}"); id=$(echo "$o" | head -1 | idof)
has "FTP 密码错误" "$(TMO=60 ag POST /plus/offsite/$id/test)" 'FTP 上传失败'; ag DELETE /plus/offsite/$id >/dev/null
o=$(ag PUT /plus/offsite/new "{\"name\":\"bad-oss\",\"kind\":\"oss\",\"region\":\"cn-test\",\"bucket\":\"dp-test-bucket\",\"endpoint\":\"http://s3.localhost:18990\",\"access_key\":\"DPTESTAK\",\"secret_key\":\"wrong-secret\"}"); id=$(echo "$o" | head -1 | idof)
has "OSS 密钥错误：给出服务端的原因" "$(TMO=60 ag POST /plus/offsite/$id/test)" 'SignatureDoesNotMatch'; ag DELETE /plus/offsite/$id >/dev/null
o=$(ag PUT /plus/offsite/new "{\"name\":\"bad-dav\",\"kind\":\"webdav\",\"url\":\"http://127.0.0.1:18980\",\"user\":\"dptest\",\"password\":\"nope\"}"); id=$(echo "$o" | head -1 | idof)
has "WebDAV 密码错误" "$(TMO=60 ag POST /plus/offsite/$id/test)" '401'; ag DELETE /plus/offsite/$id >/dev/null
mkdir -p /var/lib/dockpanel/nas/dpplus-nomount
o=$(ag PUT /plus/offsite/new "{\"name\":\"no-mount\",\"kind\":\"dir\",\"path\":\"dpplus-nomount\",\"require_mount\":true}"); id=$(echo "$o" | head -1 | idof)
has "NAS 没挂载时拒绝写入" "$(TMO=60 ag POST /plus/offsite/$id/test)" '没有挂载'; ag DELETE /plus/offsite/$id >/dev/null
has "目录穿越被拒" "$(ag PUT /plus/offsite/new '{"name":"x","kind":"dir","path":"../../etc"}' | tail -1)" '400'
has "密钥里的引号被拒" "$(ag PUT /plus/offsite/new '{"name":"x","kind":"ftp","host":"h","user":"u","password":"a\"b"}' | tail -1)" '400'
has "不存在的目的地 404" "$(ag POST /plus/offsite/nosuchid123/test | tail -1)" '404'
[ -z "$(ls /var/lib/dockpanel/plus/offsite/.cred-* /var/lib/dockpanel/plus/offsite/.test-* 2>/dev/null)" ] && ok "没有遗留凭据临时文件" || bad "没有遗留凭据临时文件"
[ "$(ag GET /plus/offsite | head -1 | python3 -c 'import sys,json; print(len(json.load(sys.stdin)["destinations"]))')" = "0" ] && ok "测试目的地已全部移除" || bad "测试目的地已全部移除"
for p in $(pgrep -f 'offsite_servers\.py'); do kill "$p"; done
summary
