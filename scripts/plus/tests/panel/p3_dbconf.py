"""导入后自动改写数据库配置、撤销导入：经面板接口的整链路，节点侧由 check_dbconf.sh 核对。"""
import json
from lib import call, login, ck, sh, node, steps, no_site, raise_site_limit, summary, HERE, INBOX
B = INBOX + '/dpplus-panel-wp'; D = 'btwp.dockpanel.test'
login(); no_site(D); raise_site_limit()
out = sh('python3', HERE + '/mkbundle_wp.py', B); ck('造测试迁移包', 'bundle at' in out, out)
mine = []
try:
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': B}); ck('读取迁移包', s == 200 and len(j['manifest']['sites']) == 1, (s, j))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': B, 'site': D, 'databases': ['bt_wp']}, 1900)
    txt = json.dumps(j, ensure_ascii=False); print(txt[:1800])
    ck('导入成功', s == 200 and j.get('ok') is True, (s, txt))
    ck('返回了导入记录编号', bool(j.get('import_id')))
    cfg = steps(j, '数据库配置')
    ck('报告改写了 wp-config.php', len(cfg) == 1 and cfg[0]['ok'] and 'wp-config.php' in cfg[0]['detail'] and 'WordPress' in cfg[0]['detail'], cfg)
    ck('说明了改了哪些项和原文件存在哪', cfg and 'DB_PASSWORD' in cfg[0]['detail'] and '/var/lib/dockpanel/plus/bt-dbconf/' in cfg[0]['detail'], cfg)
    notes = [x['detail'] for x in j.get('steps', []) if x.get('note')]
    ck('提示 .env 配的是另一个库', any('.env' in n and 'some_other_db' in n for n in notes), notes)
    ck('响应里没有任何密码', 'old-server-password' not in txt and '"password"' not in txt)
    node('check_dbconf.sh', 'after-import')
    s, j = call('GET', '/api/plus/bt/imports'); mine = [x for x in j.get('imports', []) if x['domain'] == D]
    ck('出现在可撤销列表里，带数据库数', s == 200 and len(mine) == 1 and mine[0]['databases'] == 1, (s, j))
    s, j = call('POST', '/api/plus/bt/imports/00000000-0000-0000-0000-000000000000/undo'); ck('不存在的记录 404', s == 404, (s, j))
finally:
    s, j = call('POST', f"/api/plus/bt/imports/{mine[0]['id']}/undo", None, 600) if mine else (0, {})
    ck('撤销', s == 200 and j.get('ok') and D in j.get('detail', ''), (s, j))
    s, sites = call('GET', '/api/sites'); ck('站点不在了', all(x['domain'] != D for x in sites), [x['domain'] for x in sites])
    s, dbs = call('GET', '/api/databases'); ck('数据库不在了', all(x['name'] != 'bt_wp' for x in dbs), [x['name'] for x in dbs])
    s, j = call('GET', '/api/plus/bt/imports'); ck('列表里没有了', all(x['domain'] != D for x in j.get('imports', [])), j)
    s, j = call('POST', f"/api/plus/bt/imports/{mine[0]['id']}/undo") if mine else (0, {}); ck('再撤销一次 404', s == 404, (s, j))
    node('check_dbconf.sh', 'after-undo')
    s, j = call('POST', '/api/plus/bt/bundles/remove', {'name': 'dpplus-panel-wp'}); ck('删掉测试迁移包', s == 200 and j.get('ok'), (s, j))
summary()
