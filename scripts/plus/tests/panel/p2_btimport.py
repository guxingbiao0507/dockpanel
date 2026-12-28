"""迁移包导入的整链路：预览方案、导入两个站点（旧版 PHP、伪静态、反代、别名、数据库）、计划任务，最后用撤销导入收尾。"""
import json, os
from lib import agent, call, login, ck, sh, node, steps, undo_import, delete_cron, no_site, raise_site_limit, serve, stop, summary, HERE, WORK, INBOX
D = INBOX + '/dpplus-panel-bundle'; SHOP, SPA, NOIMG = 'btshop.dockpanel.test', 'btspa.dockpanel.test', 'btnoimg.dockpanel.test'
IMAGES = '/var/lib/dockpanel/plus/php/images.json'; images = open(IMAGES).read() if os.path.exists(IMAGES) else None
login(); no_site(SHOP, SPA, NOIMG); raise_site_limit()
out = sh('python3', HERE + '/mkbundle.py', D); ck('造测试迁移包', 'bundle at' in out, out)
up = WORK + '/panel-upstream'; os.makedirs(up, exist_ok=True); open(up + '/hello.txt', 'w').write('backend-says-hi')
backend = serve('python3', '-m', 'http.server', '18990', '--bind', '127.0.0.1', cwd=up, ready='http://127.0.0.1:18990/hello.txt')
try:
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': '/root/nope'}); ck('/root 下的目录给出明确指引', s == 400 and 'bt-import' in j.get('error', ''), (s, j))
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': '/etc'}); ck('不是迁移包 400', s == 400 and 'manifest' in j.get('error', ''), (s, j))
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': D}); ck('读取迁移包', s == 200 and len(j['manifest']['sites']) == 5, (s, j))
    m = j['manifest']
    ck('密码不出节点', 'should-never-leave-the-node' not in json.dumps(j) and m['databases'][0]['password'] is None)
    plan = lambda name: [x for x in m['sites'] if x['name'] == name][0]
    shop = plan(SHOP)['_plan']
    ck('方案：旧版 PHP 7.4 + 伪静态 + 反代 + 别名', shop['legacy_php'] == '7.4' and shop['rewrite'] and len(shop['proxies']) == 1 and shop['aliases'] == ['www.' + SHOP] and shop['files'], shop)
    ck('方案：没有迁移的端口绑定写明', any(SHOP + ':8080' in n for n in shop['notes']), shop['notes'])
    spa = plan(SPA)['_plan']
    ck('方案：PHP 8.3 原生', spa['runtime'] == 'php' and spa['php_version'] == '8.3' and spa['legacy_php'] == '' and not spa['blockers'], spa)
    old = plan('btold82.dockpanel.test')['_plan']
    ck('方案：节点没装的 PHP 8.2 提前指出', old['blockers'] and 'PHP 8.2' in old['blockers'][0], old)
    evil = plan('btevil.dockpanel.test')
    ck('包外路径不算有文件', evil['_has']['files'] is False and evil['_plan']['files'] is False, evil['_has'])

    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': SHOP, 'databases': ['bt_shop', 'bt_pg']}, 1900)
    print(json.dumps(j, ensure_ascii=False)[:1500])
    ck('导入站点一', s == 200 and steps(j, '创建站点') and steps(j, '创建站点')[0]['ok'], (s, j))
    ck('别名', any(x['ok'] for x in steps(j, '附加域名')), steps(j, '附加域名'))
    ck('站点配置（伪静态、旧版 PHP、反代）', steps(j, '站点配置') and steps(j, '站点配置')[0]['ok'], steps(j, '站点配置'))
    ck('文件', steps(j, '站点文件') and steps(j, '站点文件')[0]['ok'], steps(j, '站点文件'))
    dbs = steps(j, '数据库')
    ck('MySQL 库已导入', any(x['ok'] and 'bt_shop' in x['detail'] for x in dbs), dbs)
    ck('PostgreSQL 库被如实拒绝', any((not x['ok']) and 'bt_pg' in x['detail'] for x in dbs), dbs)
    ck('整体标记为有失败步骤', j.get('ok') is False)
    notes = [x['detail'] for x in j.get('steps', []) if x.get('note')]
    ck('没有可改写的配置文件时明说要手工改', any('没有找到能自动改写的配置文件' in n for n in notes), notes)

    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': SPA}, 900)
    ck('导入站点二（运行目录 /web）', s == 200 and j.get('ok') and '运行目录' in json.dumps(j, ensure_ascii=False), (s, j))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': SHOP})
    ck('重复导入被拒且不破坏', s == 200 and j.get('ok') is False and len(j['steps']) == 1, (s, j))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': 'btold82.dockpanel.test'}); ck('缺 PHP 的站点不创建', s == 200 and j.get('ok') is False and 'PHP 8.2' in j['steps'][0]['detail'], (s, j))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': 'nosuch.example.com'}); ck('不存在的站点 404', s == 404, (s, j))

    # 旧版 PHP 的镜像拉不到：说清原因，伪静态和反代照常生效，站点先用面板自带的 PHP 跑
    php70 = lambda: next(v for v in agent('GET', '/plus/php/legacy')[1]['versions'] if v['version'] == '7.0')
    ck('节点上还没有 PHP 7.0', php70()['state'] == 'absent', php70())
    os.makedirs(os.path.dirname(IMAGES), exist_ok=True)
    open(IMAGES, 'w').write(json.dumps({**json.loads(images or '{}'), '7.0': '127.0.0.1:1/dpplus/none:7.0'}))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': D, 'site': NOIMG}, 900); conf = steps(j, '站点配置')
    ck('镜像拉不到：伪静态和反代照常生效', s == 200 and [x['detail'] for x in conf if x['ok']] == ['伪静态、反向代理'], (s, j))
    bad = [x['detail'] for x in conf if not x['ok']]
    ck('镜像拉不到：说清是哪个镜像、怎么办、现在用什么跑', len(bad) == 1 and all(w in bad[0] for w in ('旧版 PHP 7.0', '拉取镜像 127.0.0.1:1/dpplus/none:7.0 失败', 'images.json', '暂时用 PHP 8.3')) and 'Reference' not in bad[0], bad)
    ck('镜像拉不到：文件照常导入，整体标记为有失败步骤', steps(j, '站点文件') and steps(j, '站点文件')[0]['ok'] and j['ok'] is False, j)
    node('check_btimport_noimg.sh')
    sid = next(x['id'] for x in call('GET', '/api/sites')[1] if x['domain'] == NOIMG); cfg = call('GET', f'/api/plus/sites/{sid}/vhost')[1]['config']
    s, j = call('PUT', f'/api/plus/sites/{sid}/vhost', {**cfg, 'php_version': '7.0'}, 900)
    ck('在站点设置里切换时也说清原因', s == 422 and '拉取镜像' in j.get('error', ''), (s, j))
    ck('没切成的站点不算在 PHP 7.0 名下，原设置不变', php70()['sites'] == [] and call('GET', f'/api/plus/sites/{sid}/vhost')[1]['config'] == cfg, php70())

    for cid, want, word in [(11, True, '/www/'), (12, True, '已创建'), (13, False, '备份管理'), (14, False, 'cron')]:
        s, j = call('POST', '/api/plus/bt/import-cron', {'dir': D, 'id': cid})
        ck(f'计划任务 {cid}', s == 200 and j['ok'] is want and word in j['detail'], (s, j))
    s, j = call('GET', '/api/plus/cron'); names = json.dumps(j, ensure_ascii=False)
    ck('任务出现在计划任务里', '清理临时文件' in names and '访问心跳' in names, names[:300])
    node('check_btimport.sh')
finally:
    # 收尾：只清这次测试自己建的东西
    if images is not None: open(IMAGES, 'w').write(images)
    elif os.path.exists(IMAGES): os.remove(IMAGES)
    ck('撤销站点一的导入', undo_import(SHOP)); ck('撤销站点二的导入', undo_import(SPA)); ck('撤销镜像拉不到的站点', undo_import(NOIMG))
    ck('删除导入的两个计划任务', delete_cron('清理临时文件') + delete_cron('访问心跳') == 2)
    s, j = call('POST', '/api/plus/bt/bundles/remove', {'name': 'dpplus-panel-bundle'}); ck('删掉测试迁移包', s == 200, (s, j))
    stop(backend); os.remove(up + '/hello.txt'); os.rmdir(up)
s, sites = call('GET', '/api/sites'); ck('站点都不在了', not [x for x in sites if x['domain'] in (SHOP, SPA, NOIMG)])
summary()
