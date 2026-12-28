#!/usr/bin/env python3
"""造一个仿真的宝塔迁移包（域名、库名全部虚构）。用法：mkbundle.py <输出目录，必须还不存在>"""
import gzip, io, json, os, shutil, sys, tarfile

out = sys.argv[1]
if os.path.exists(out): sys.exit(out + ' 已存在，不覆盖')
os.makedirs(out + '/sites/btshop.dockpanel.test', 0o700)
os.makedirs(out + '/sites/btspa.dockpanel.test')
os.makedirs(out + '/databases')

def tgz(path, files):
    with tarfile.open(path, 'w:gz') as t:
        for name, data in files.items():
            b = data.encode(); i = tarfile.TarInfo(name); i.size = len(b); i.mode = 0o644
            t.addfile(i, io.BytesIO(b))

# 站点一：PHP 7.4，运行目录 /，带伪静态、路径反代、数据库
tgz(out + '/sites/btshop.dockpanel.test/files.tar.gz', {
    'index.php': '<?php echo "BT-SHOP php=" . PHP_VERSION . " path=" . ($_GET["s"] ?? "-");',
    'static/a.txt': 'asset-ok',
})
open(out + '/sites/btshop.dockpanel.test/rewrite.conf', 'w').write(
    'location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n    }\n}\n')
# 站点二：ThinkPHP 式布局，运行目录 /web，PHP 8.3
tgz(out + '/sites/btspa.dockpanel.test/files.tar.gz', {
    'web/index.php': '<?php echo "BT-SPA php=" . PHP_VERSION . " cfg=" . (file_exists(__DIR__ . "/../config/app.php") ? "found" : "missing");',
    'config/app.php': '<?php return [];',
})
with gzip.open(out + '/databases/bt_shop.sql.gz', 'wt') as f:
    f.write("CREATE TABLE goods (id INT PRIMARY KEY, name VARCHAR(50)) DEFAULT CHARSET=utf8mb4;\n"
            "INSERT INTO goods VALUES (1,'茶叶'),(2,'瓷器'),(3,'丝绸');\n")

site = lambda **k: dict({'status': 'running', 'project_type': 'PHP', 'run_path': '/', 'bindings': [], 'redirects': [], 'dir_auth': [],
                         'hotlink': {'enabled': False}, 'ssl': {'enabled': False}, 'compat': {'notes': []}, 'proxies': []}, **k)
manifest = {
    'schema_version': 1, 'tool_version': 'test', 'generated_at': '2026-12-25T00:00:00Z', 'mode': 'export', 'secrets_included': False,
    'host': {'os': 'Test Linux', 'panel_version': '9.9.9', 'webserver': 'nginx', 'php_versions': [], 'mysql_version': '5.7.44'},
    'export': {'with_files': True, 'with_db': True, 'with_secrets': False},
    'sites': [
        site(id=1, name='btshop.dockpanel.test', path='/www/wwwroot/btshop.dockpanel.test', php_version='74',
             domains=[{'name': 'btshop.dockpanel.test', 'port': 80}, {'name': 'www.btshop.dockpanel.test', 'port': 80}, {'name': 'btshop.dockpanel.test', 'port': 8080}],
             rewrite={'present': True, 'defines_root_location': True},
             proxies=[{'name': 'api', 'path': '/upstream/', 'target': 'http://127.0.0.1:18990/', 'host_header': '$host', 'websocket': False,
                       'cache': False, 'sub_filters': [], 'advanced': False, 'enabled': True, 'source': 'panel', 'file': None}],
             bundle={'dir': 'sites/btshop.dockpanel.test', 'rewrite': 'sites/btshop.dockpanel.test/rewrite.conf',
                     'files_archive': 'sites/btshop.dockpanel.test/files.tar.gz', 'files_stats': {'files': 2, 'bytes': 100},
                     'ssl_fullchain': None, 'ssl_privkey': None}),
        site(id=2, name='btspa.dockpanel.test', path='/www/wwwroot/btspa.dockpanel.test', php_version='83', run_path='/web',
             domains=[{'name': 'btspa.dockpanel.test', 'port': 80}], rewrite={'present': False},
             bundle={'dir': 'sites/btspa.dockpanel.test', 'rewrite': None, 'files_archive': 'sites/btspa.dockpanel.test/files.tar.gz',
                     'files_stats': {'files': 2, 'bytes': 100}, 'ssl_fullchain': None, 'ssl_privkey': None}),
        site(id=4, name='btold82.dockpanel.test', path='/www/wwwroot/y', php_version='82', domains=[{'name': 'btold82.dockpanel.test', 'port': 80}],
             rewrite={'present': False}, bundle={'dir': 'sites/y', 'rewrite': None, 'files_archive': None, 'files_stats': {}}),
        # 旧版 PHP 的镜像拉不到的站点（测试里把 7.0 指到一个不存在的仓库）；文件和伪静态借用站点一的
        site(id=5, name='btnoimg.dockpanel.test', path='/www/wwwroot/btnoimg.dockpanel.test', php_version='70',
             domains=[{'name': 'btnoimg.dockpanel.test', 'port': 80}], rewrite={'present': True, 'defines_root_location': True},
             proxies=[{'name': 'api', 'path': '/upstream/', 'target': 'http://127.0.0.1:18990/', 'host_header': '$host', 'websocket': False,
                       'cache': False, 'sub_filters': [], 'advanced': False, 'enabled': True, 'source': 'panel', 'file': None}],
             bundle={'dir': 'sites/btshop.dockpanel.test', 'rewrite': 'sites/btshop.dockpanel.test/rewrite.conf',
                     'files_archive': 'sites/btshop.dockpanel.test/files.tar.gz', 'files_stats': {'files': 2, 'bytes': 100},
                     'ssl_fullchain': None, 'ssl_privkey': None}),
        site(id=3, name='btevil.dockpanel.test', path='/www/wwwroot/x', php_version='00', domains=[{'name': 'btevil.dockpanel.test', 'port': 80}],
             rewrite={'present': True}, bundle={'dir': 'sites/x', 'rewrite': '../../../etc/passwd', 'files_archive': '/etc/shadow', 'files_stats': {}}),
    ],
    'databases': [
        {'id': 1, 'site_id': 1, 'name': 'bt_shop', 'username': 'bt_shop', 'type': 'MySQL', 'password': 'should-never-leave-the-node',
         'password_state': 'plain', 'access': '127.0.0.1', 'remote_server': None, 'size_bytes': 16384, 'dump': 'databases/bt_shop.sql.gz'},
        {'id': 2, 'site_id': None, 'name': 'bt_pg', 'username': 'x', 'type': 'PgSQL', 'password': None, 'size_bytes': None, 'dump': None},
    ],
    'ftps': [], 'plugins': [], 'firewall': {'rules': 0, 'open_ports': []}, 'docker': {}, 'warnings': ['这是测试用的仿真迁移包'],
    'crons': [
        {'id': 11, 'name': '清理临时文件', 'type': 'toShell', 'cron_expr': '30 2 * * *', 'status': 'enabled', 'script': 'find /www/wwwroot/btshop.dockpanel.test/tmp -mtime +7 -delete'},
        {'id': 12, 'name': '访问心跳', 'type': 'toUrl', 'cron_expr': '*/10 * * * *', 'status': 'disabled', 'url': 'https://btshop.dockpanel.test/cron'},
        {'id': 13, 'name': '备份数据库', 'type': 'database', 'cron_expr': '0 3 * * *', 'status': 'enabled', 'target': 'bt_shop'},
        {'id': 14, 'name': '每 5 秒', 'type': 'toShell', 'cron_expr': None, 'status': 'enabled', 'script': 'true'},
    ],
}
json.dump(manifest, open(out + '/manifest.json', 'w'), ensure_ascii=False, indent=1)
print('bundle at', out)
