#!/usr/bin/env python3
"""仿真的宝塔面板 API，只用于测试「通过宝塔 API 拉取」。
接口、参数和返回结构按宝塔 11.8.1 源码里的写法来；数据全部虚构。
用法：btmock.py <端口> <数据目录> <密钥文件> <标签> [deny-ip]"""
import gzip, hashlib, io, json, os, subprocess, sys, tarfile, time, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT, ROOT, KEYFILE, TAG = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
DENY = len(sys.argv) > 5 and sys.argv[5] == 'deny-ip'
TOKEN = hashlib.md5(open(KEYFILE).read().strip().encode()).hexdigest()   # 宝塔存的是 md5(密钥)
LOG = os.path.join(ROOT, 'requests.log')
os.makedirs(ROOT + '/backup/site', exist_ok=True); os.makedirs(ROOT + '/backup/database', exist_ok=True)
SHOP, OLD = 'apishop-%s.dockpanel.test' % TAG, 'apiold-%s.dockpanel.test' % TAG
DB1, DB2 = 'api_shop_' + TAG, 'api_old_' + TAG

def tgz(path, files, folder='.'):
    """和 tar 命令打出来的一样：先是目录本身，再是里面的文件。"""
    with tarfile.open(path, 'w:gz') as t:
        d = tarfile.TarInfo(folder); d.type = tarfile.DIRTYPE; d.mode = 0o755; t.addfile(d)
        for name, data in files.items():
            b = data.encode(); i = tarfile.TarInfo(folder + '/' + name); i.size = len(b); i.mode = 0o644; t.addfile(i, io.BytesIO(b))

class RawName(zipfile.ZipInfo):
    """zip 命令在非 UTF-8 环境里写的文件名：直接放原始字节，不注明编码。"""
    def _encodeFilenameFlags(self): return self.filename.encode(), self.flag_bits & ~0x800

# 站点一：有两份现成的备份（应取较新的一份），数据库备份是宝塔 11 的 .sql.zip
tgz(ROOT + '/backup/site/shop_old.tar.gz', {'index.php': '<?php echo "STALE";'})
# 宝塔的计划任务备份把站点目录本身也打进包里，文件都在「站点目录名/」下面
tgz(ROOT + '/backup/site/shop_new.tar.gz', {'index.php': '<?php echo "API-SHOP php=" . PHP_VERSION . " path=" . ($_GET["s"] ?? "-");', 'static/a.txt': 'asset-ok'}, SHOP)
with zipfile.ZipFile(ROOT + '/backup/database/shop.sql.zip', 'w') as z:
    z.writestr(DB1 + '_2026-12-25_mysql_data.sql', "CREATE TABLE goods (id INT PRIMARY KEY, name VARCHAR(50)) DEFAULT CHARSET=utf8mb4;\nINSERT INTO goods VALUES (1,'茶叶'),(2,'瓷器');\n")
subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=' + SHOP,
                '-addext', 'subjectAltName=DNS:%s,DNS:www.%s' % (SHOP, SHOP), '-keyout', ROOT + '/key.pem', '-out', ROOT + '/cert.pem'], check=True, capture_output=True)

SITES = [
    {'id': 1, 'name': SHOP, 'path': '/www/wwwroot/' + SHOP, 'status': '1', 'ps': '', 'addtime': '2026-01-01 00:00:00', 'project_type': 'PHP', 'backup_count': 2},
    {'id': 2, 'name': OLD, 'path': '/www/wwwroot/' + OLD, 'status': '0', 'ps': '', 'addtime': '2026-01-01 00:00:00', 'project_type': 'PHP', 'backup_count': 0},
    {'id': 3, 'name': '中文站', 'path': '/www/wwwroot/cn', 'status': '1', 'ps': '', 'addtime': '2026-01-01 00:00:00', 'project_type': 'PHP', 'backup_count': 0},
]
DOMAINS = {1: [{'id': 1, 'pid': 1, 'name': SHOP, 'port': 80, 'addtime': ''}, {'id': 2, 'pid': 1, 'name': 'www.' + SHOP, 'port': 80, 'addtime': ''}],
           2: [{'id': 3, 'pid': 2, 'name': OLD, 'port': 80, 'addtime': ''}], 3: [{'id': 4, 'pid': 3, 'name': 'cn.example.com', 'port': 80, 'addtime': ''}]}
PHP = {SHOP: '74', OLD: '83', '中文站': '00'}
DBS = [
    {'id': 1, 'pid': 1, 'name': DB1, 'username': DB1, 'password': 'mock-secret-must-not-be-kept', 'accept': '127.0.0.1', 'ps': '', 'addtime': '', 'db_type': 0, 'sid': 0, 'type': 'MySQL'},
    {'id': 2, 'pid': 2, 'name': DB2, 'username': DB2, 'password': 'mock-secret-must-not-be-kept', 'accept': '127.0.0.1', 'ps': '', 'addtime': '', 'db_type': 0, 'sid': 0, 'type': 'MySQL'},
    {'id': 3, 'pid': 0, 'name': 'api_loose_' + TAG, 'username': 'x', 'password': 'mock-secret-must-not-be-kept', 'accept': '127.0.0.1', 'ps': '', 'addtime': '', 'db_type': 0, 'sid': 0, 'type': 'MySQL'},
]
BACKUPS = [
    {'id': 1, 'type': 0, 'name': 'shop_old.tar.gz', 'pid': 1, 'filename': ROOT + '/backup/site/shop_old.tar.gz', 'size': 0, 'addtime': '', 'ps': '无'},
    {'id': 2, 'type': 0, 'name': 'shop_new.tar.gz', 'pid': 1, 'filename': ROOT + '/backup/site/shop_new.tar.gz', 'size': 0, 'addtime': '2026-01-05 03:00:00', 'ps': '无'},
    {'id': 3, 'type': 0, 'name': 'cloud.tar.gz', 'pid': 1, 'filename': 'qiniu', 'size': 999, 'addtime': '', 'ps': '无'},
    {'id': 4, 'type': 1, 'name': 'shop.sql.zip', 'pid': 1, 'filename': ROOT + '/backup/database/shop.sql.zip', 'size': 0, 'addtime': '', 'ps': '手动备份'},
]
FILES = {
    '/www/server/panel/vhost/rewrite/%s.conf' % SHOP: 'location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n    }\n}\n',
    '/www/server/panel/vhost/rewrite/%s.conf' % OLD: '# 没有规则\n',
    '/www/server/panel/data/proxyfile.json': json.dumps([
        {'proxyname': 'api', 'sitename': SHOP, 'proxydir': '/upstream/', 'proxysite': 'http://127.0.0.1:18990', 'todomain': '$host', 'type': 1, 'cache': 0,
         'subfilter': [{'sub1': '', 'sub2': ''}], 'advanced': 0, 'cachetime': 1},
        {'proxyname': 'other', 'sitename': 'someone-else.example.com', 'proxydir': '/', 'proxysite': 'http://10.0.0.1', 'todomain': '$host', 'type': 1, 'cache': 0, 'subfilter': [], 'advanced': 0, 'cachetime': 1}]),
}
CRONS = [
    {'id': 21, 'name': '清理缓存', 'type': 'day', 'where1': '', 'where_hour': 3, 'where_minute': 15, 'status': 1, 'sType': 'toShell', 'sBody': 'echo api-cron', 'sName': '', 'urladdress': '', 'save': '', 'backupTo': ''},
    {'id': 22, 'name': '心跳', 'type': 'minute-n', 'where1': '5', 'where_hour': '', 'where_minute': '', 'status': 0, 'sType': 'toUrl', 'sBody': '', 'sName': '', 'urladdress': 'https://example.com/ping', 'save': '', 'backupTo': ''},
    {'id': 23, 'name': '备份网站', 'type': 'day', 'where1': '', 'where_hour': 1, 'where_minute': 30, 'status': 1, 'sType': 'site', 'sBody': '', 'sName': SHOP, 'urladdress': '', 'save': 3, 'backupTo': 'localhost'},
]

def msg(ok, text): return {'status': ok, 'msg': text}

def sized(rows):
    out = []
    for r in rows:
        r = dict(r)
        if r['size'] == 0 and os.path.exists(r['filename']): r['size'] = os.path.getsize(r['filename'])
        out.append(r)
    return out

def handle(path, action, p):
    if path == '/system' and action == 'GetSystemTotal': return {'version': '11.8.1', 'system': 'Mock Linux 1.0', 'cpuNum': 2}
    if path == '/system' and action == 'GetConcifInfo': return {'webserver': 'nginx', 'sites_path': '/www/wwwroot'}
    if path == '/data' and action == 'getData':
        t = p.get('table')
        if t == 'sites': return {'data': SITES, 'page': '<div>共3条</div>', 'where': ''}
        if t == 'databases': return {'data': DBS, 'page': '', 'where': ''}
        if t == 'domain': return DOMAINS.get(int(p.get('search', 0)), [])
        if t == 'backup': return {'data': sized([b for b in BACKUPS if str(b['pid']) == p.get('search') and str(b['type']) == p.get('type')]), 'page': ''}
    if path == '/site' and action == 'GetSitePHPVersion': return {'phpversion': PHP.get(p.get('siteName'), '00'), 'tomcat': -1, 'php_other': ''}
    if path == '/site' and action == 'GetDirUserINI': return {'userini': True, 'runPath': {'runPath': '/', 'dirs': ['/']}, 'pass': False, 'logs': True}
    if path == '/site' and action == 'GetSSL':
        if p.get('siteName') == SHOP: return {'status': True, 'key': open(ROOT + '/key.pem').read(), 'csr': open(ROOT + '/cert.pem').read(), 'type': 0, 'httpTohttps': False}
        return {'status': False, 'key': False, 'csr': False, 'type': -1}
    if path == '/files' and action == 'GetFileBody':
        f = p.get('path', '')
        return {'status': True, 'data': FILES[f], 'encoding': 'utf-8'} if f in FILES else msg(False, '文件不存在')
    if path == '/crontab' and action == 'GetCrontab': return CRONS
    if path == '/site' and action == 'ToBackup':      # 旧版宝塔的站点备份是 zip
        if p.get('id') != '2': return msg(False, '未找到对应网站')
        f = ROOT + '/backup/site/old_made.zip'
        with zipfile.ZipFile(f, 'w') as z:
            z.writestr('index.php', '<?php echo "API-OLD php=" . PHP_VERSION;'); z.writestr('sub/b.txt', 'zip-ok')
            z.writestr(RawName('sub/说明.txt'), 'zh-ok'); z.writestr('.user.ini', 'open_basedir=/www/wwwroot/%s/:/tmp/' % OLD)
        BACKUPS.append({'id': 50, 'type': 0, 'name': 'old_made.zip', 'pid': 2, 'filename': f, 'size': 0, 'addtime': time.strftime('%Y-%m-%d %H:%M:%S'), 'ps': '无'})
        return msg(True, '备份成功!')
    if path == '/database' and action == 'ToBackup':  # 旧版宝塔的数据库备份是 .sql.gz
        if p.get('id') != '2': return msg(False, '数据库不存在！')
        f = ROOT + '/backup/database/old_made.sql.gz'
        with gzip.open(f, 'wt') as g: g.write("CREATE TABLE notes (id INT PRIMARY KEY, body VARCHAR(50)) DEFAULT CHARSET=utf8mb4;\nINSERT INTO notes VALUES (1,'旧站数据');\n")
        BACKUPS.append({'id': 51, 'type': 1, 'name': 'old_made.sql.gz', 'pid': 2, 'filename': f, 'size': os.path.getsize(f), 'addtime': time.strftime('%Y-%m-%d %H:%M:%S'), 'ps': '手动备份'})
        return msg(True, '备份成功!')
    return msg(False, '未知的接口 %s %s' % (path, action))

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body, ctype='application/json'):
        b = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code); self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def both(self):
        u = urlparse(self.path); p = {k: v[0] for k, v in parse_qs(u.query).items()}
        n = int(self.headers.get('Content-Length') or 0)
        if n: p.update({k: v[0] for k, v in parse_qs(self.rfile.read(n).decode()).items()})
        with open(LOG, 'a') as f: f.write('%s %s %s\n' % (self.command, u.path, p.get('action', p.get('filename', ''))))
        if 'request_token' not in p or 'request_time' not in p:      # 宝塔：没带令牌就跳到登录页
            return self.send(200, b'<html><title>login</title></html>', 'text/html')
        if DENY: return self.send(200, msg(False, 'IP校验失败,您的访问IP为[203.0.113.7]'))
        if p['request_token'] != hashlib.md5((p['request_time'] + TOKEN).encode()).hexdigest() or abs(time.time() - int(p['request_time'])) > 600:
            return self.send(200, msg(False, '密钥校验失败'))
        if u.path == '/download':
            f = p.get('filename', '')
            if not f.startswith(ROOT + '/backup/') or not os.path.isfile(f): return self.send(200, msg(False, 'FILE_NOT_EXISTS'))
            return self.send(200, open(f, 'rb').read(), 'application/octet-stream')
        self.send(200, handle(u.path, p.get('action', ''), p))
    do_GET = do_POST = both

ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
