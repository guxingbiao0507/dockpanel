"""导入后自动改写数据库配置、撤销导入：经面板接口的整链路，节点侧由 check_dbconf.sh 核对。"""
import json
from lib import call, login, ck, sh, node, steps, no_site, raise_site_limit, db, summary, HERE, INBOX
import lib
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
    ck('列表标明这是我导入的', mine and mine[0]['mine'] is True and mine[0]['by'] == lib.EMAIL, mine)
    s, j = call('POST', '/api/plus/bt/imports/00000000-0000-0000-0000-000000000000/undo'); ck('不存在的记录 404', s == 404, (s, j))

    # 别的账号导入的站点：看得到这条记录，但撤销要被明确拒绝。
    # 面板不允许删除或降级另一个管理员，所以不真的建第二个管理员，而是把这条记录临时记到一个不存在的账号名下。
    if mine and db('SELECT 1') == '1':
        me = db(f"SELECT user_id FROM plus_bt_imports WHERE id = '{mine[0]['id']}'")
        db(f"UPDATE plus_bt_imports SET user_id = '00000000-0000-0000-0000-00000000dead' WHERE id = '{mine[0]['id']}'")
        try:
            s, j = call('GET', '/api/plus/bt/imports'); theirs = [x for x in j.get('imports', []) if x['domain'] == D] if s == 200 else []
            ck('列表里标明是别的账号导入的', len(theirs) == 1 and theirs[0]['mine'] is False and theirs[0]['by'] != lib.EMAIL, (s, j))
            s, j = call('POST', f"/api/plus/bt/imports/{mine[0]['id']}/undo")
            ck('撤销被拒，并说明站点归谁', s == 403 and '归该账号所有' in j.get('error', ''), (s, j))
            s, sites = call('GET', '/api/sites'); ck('站点还在', any(x['domain'] == D for x in sites))
        finally:
            db(f"UPDATE plus_bt_imports SET user_id = '{me}' WHERE id = '{mine[0]['id']}'")
        s, j = call('GET', '/api/plus/bt/imports'); ck('记录改回来后又是我的', any(x['domain'] == D and x['mine'] for x in j.get('imports', [])), j)
    else:
        ck('能连上面板的数据库来模拟别的账号', False, '找不到面板的 PostgreSQL 容器')

    # 另存的原配置：能列出、能单独删除，删除有审计
    s, j = call('GET', '/api/plus/bt/kept-configs'); k = [x for x in j.get('kept', []) if x['domain'] == D] if s == 200 else []
    ck('另存的原配置出现在列表里', len(k) == 1 and k[0]['files'] == 1 and k[0]['dir'].startswith('/var/lib/dockpanel/plus/bt-dbconf/'), (s, j))
    ck('列表里没有密码', 'old-server-password' not in json.dumps(j))
    s, j = call('POST', '/api/plus/bt/kept-configs/remove', {'domain': '../etc'}); ck('不合法的域名 400', s == 400, (s, j))
    s, j = call('POST', '/api/plus/bt/kept-configs/remove', {'domain': D}); ck('删除另存的原配置', s == 200 and j.get('removed') is True, (s, j))
    s, j = call('GET', '/api/plus/bt/kept-configs'); ck('列表里没有了', s == 200 and all(x['domain'] != D for x in j['kept']), (s, j))
    s, logs = call('GET', '/api/activity?action=plus.bt.kept_remove&limit=20')
    ck('删除留下了审计记录', isinstance(logs, list) and any(l['target_name'] == D and l['user_email'] == lib.EMAIL and l['server_id'] for l in logs), str(logs)[:300])
    s, j = call('GET', '/api/sites'); ck('站点不受影响', any(x['domain'] == D for x in j))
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
