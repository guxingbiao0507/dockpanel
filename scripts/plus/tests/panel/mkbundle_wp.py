"""造一个测试迁移包：一个带 wp-config.php 的 PHP 7.4 站点和它的 MySQL 库，用来测“导入后自动改写数据库配置”和“撤销导入”。
用法：mkbundle_wp.py <输出目录>"""
import sys, os, io, json, gzip, tarfile
out = sys.argv[1]; D = 'btwp.dockpanel.test'
if os.path.exists(out): sys.exit(out + ' 已存在，不覆盖')
os.makedirs(out + '/sites/' + D, exist_ok=True); os.makedirs(out + '/databases', exist_ok=True)
files = {
    'wp-config.php': "<?php\ndefine( 'DB_NAME', 'bt_wp' );\ndefine( 'DB_USER', 'olduser' );\ndefine( 'DB_PASSWORD', 'old-server-password' );\ndefine( 'DB_HOST', 'localhost' );\n$table_prefix = 'wp_';\n",
    '.env': "APP_NAME=Other\nDB_HOST=10.9.9.9\nDB_DATABASE=some_other_db\nDB_USERNAME=u\nDB_PASSWORD=p\n",
    'db.php': "<?php require __DIR__ . '/wp-config.php';\nmysqli_report(MYSQLI_REPORT_OFF);\n$p = explode(':', DB_HOST);\n$m = @new mysqli($p[0], DB_USER, DB_PASSWORD, DB_NAME, (int)($p[1] ?? 3306));\nif ($m->connect_errno) { echo 'CONNECT-FAILED ' . $m->connect_error; exit; }\n$r = $m->query('SELECT COUNT(*) FROM goods'); echo 'GOODS=' . $r->fetch_row()[0] . ' DB=' . DB_NAME;\n",
    'index.php': '<?php echo "BT-WP";',
}
with tarfile.open(out + '/sites/' + D + '/files.tar.gz', 'w:gz') as t:
    for name, data in files.items():
        b = data.encode(); i = tarfile.TarInfo(name); i.size = len(b); i.mode = 0o644; t.addfile(i, io.BytesIO(b))
with gzip.open(out + '/databases/bt_wp.sql.gz', 'wt') as f:
    f.write("CREATE TABLE goods (id INT PRIMARY KEY, name VARCHAR(50)) DEFAULT CHARSET=utf8mb4;\nINSERT INTO goods VALUES (1,'a'),(2,'b'),(3,'c');\n")
manifest = {
    'schema_version': 1, 'tool_version': 'test', 'generated_at': '2026-12-25T00:00:00Z', 'mode': 'export', 'secrets_included': False,
    'host': {'os': 'Test Linux', 'panel_version': '9.9.9', 'webserver': 'nginx', 'php_versions': [], 'mysql_version': '5.7.44'},
    'export': {'with_files': True, 'with_db': True, 'with_secrets': False},
    'sites': [{'id': 1, 'name': D, 'path': '/www/wwwroot/' + D, 'php_version': '74', 'status': 'running', 'project_type': 'PHP', 'run_path': '/',
               'domains': [{'name': D, 'port': 80}], 'bindings': [], 'redirects': [], 'dir_auth': [], 'hotlink': {'enabled': False},
               'ssl': {'enabled': False}, 'compat': {'notes': []}, 'proxies': [], 'rewrite': {'present': False},
               'bundle': {'dir': 'sites/' + D, 'rewrite': None, 'files_archive': 'sites/' + D + '/files.tar.gz', 'files_stats': {'files': 4, 'bytes': 900}, 'ssl_fullchain': None, 'ssl_privkey': None}}],
    'databases': [{'id': 1, 'site_id': 1, 'name': 'bt_wp', 'username': 'olduser', 'password': None, 'password_state': 'missing', 'access': '127.0.0.1', 'remote_server': None, 'type': 'MySQL', 'size_bytes': 100, 'dump': 'databases/bt_wp.sql.gz'}],
    'ftps': [], 'crons': [], 'plugins': [], 'firewall': {'rules': 0, 'open_ports': []}, 'docker': {}, 'warnings': ['测试用的仿真迁移包'],
}
json.dump(manifest, open(out + '/manifest.json', 'w'), ensure_ascii=False, indent=1)
print('bundle at', out)
