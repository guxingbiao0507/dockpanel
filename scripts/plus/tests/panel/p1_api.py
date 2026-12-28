"""Plus 各功能经面板接口的检查：站点增强、旧版 PHP、计划任务、负载均衡 / CDN、Pages。自己建一个测试站点，结束时删除。"""
import time
from lib import call, login, ck, no_site, raise_site_limit, summary
D = 'papi.dockpanel.test'
login(); no_site(D); raise_site_limit()
s, j = call('GET', '/api/plus/info'); ck('plus 版本', s == 200 and j.get('plus'), j)
s, j = call('GET', '/api/plus/rewrite-presets'); ck('伪静态预设 >= 12', s == 200 and len(j['presets']) >= 12, j)
tp = [p for p in j['presets'] if p['key'] == 'thinkphp'][0]
s, site = call('POST', '/api/sites', {'domain': D, 'runtime': 'php', 'php_version': '8.3'}, 300); ck('经面板建一个测试站点', s in (200, 201) and site.get('id'), (s, site)); sid = site.get('id')
s, j = call('GET', f'/api/plus/sites/{sid}/vhost'); ck('读取站点设置', s == 200 and j['domain'] == D, j)
cfg = j['config']; cfg.update(rewrite=tp['rules'], rewrite_preset='thinkphp', pathinfo=True)
s, j = call('POST', f'/api/plus/sites/{sid}/vhost/preview', cfg); ck('预览', s == 200 and 'dpplus:begin' in j.get('conf', ''), j)
s, j = call('PUT', f'/api/plus/sites/{sid}/vhost', cfg); ck('保存预设', s == 200 and j.get('ok'), j)
s, j = call('GET', '/api/plus/vhosts'); ck('列表显示已启用', s == 200 and any(x['domain'] == D and x['rewrite'] for x in j['sites']), j)
bad = dict(cfg); bad['rewrite'] = 'rewrit ^/a /b;'
s, j = call('PUT', f'/api/plus/sites/{sid}/vhost', bad); ck('错误规则 422 + 中文原因', s == 422 and 'nginx' in j.get('error', ''), (s, j))
s, j = call('PUT', f'/api/plus/sites/{sid}/vhost', {}); ck('清空', s == 200, j)
s, j = call('GET', '/api/plus/sites/00000000-0000-0000-0000-000000000000/vhost'); ck('不存在的站点 404', s == 404, (s, j))
s, j = call('GET', '/api/plus/php'); ck('旧版 PHP 列表', s == 200 and len(j['versions']) == 7, j)
s, j = call('POST', '/api/plus/php/9.9/install'); ck('未知版本被拒', s == 400, (s, j))
s, j = call('POST', '/api/plus/cron/check', {'schedule': '*/10 * * * *'}); ck('周期检查', s == 200 and j['next'], j)
s, j = call('POST', '/api/plus/cron', {'name': 'API 测试任务', 'schedule': '0 5 * * *', 'script': 'echo via-api'}); ck('创建任务', s == 200 and j.get('ok'), j)
jid = j['job']['id']
s, j = call('POST', f'/api/plus/cron/{jid}/run'); ck('立即执行', s == 200, j); time.sleep(3)
s, j = call('GET', f'/api/plus/cron/{jid}/history'); ck('执行记录', s == 200 and j['runs'] and j['runs'][0]['status'] == 'ok', j)
s, l = call('GET', f"/api/plus/cron/{jid}/log?file={j['runs'][0]['log']}"); ck('日志内容', s == 200 and 'via-api' in l.get('text', ''), l)
s, j = call('GET', f'/api/plus/cron/{jid}/log?file=../x'); ck('越权日志名被拒', s == 400, (s, j))
s, j = call('GET', '/api/plus/cron'); ck('任务列表', s == 200 and any(x['job']['id'] == jid for x in j['jobs']), j)
s, j = call('DELETE', f'/api/plus/cron/{jid}'); ck('删除任务', s == 200, j)
# 多节点负载均衡 / CDN
s, j = call('GET', '/api/plus/nodes'); ck('节点列表含 Plus 版本', s == 200 and j['nodes'] and j['nodes'][0]['plus'], j)
nid = j['nodes'][0]['id']
cfg = {'name': 'API 负载均衡', 'kind': 'lb', 'domains': ['lbapi.dockpanel.test'], 'backends': [{'addr': '127.0.0.1:18811'}, {'addr': '127.0.0.1:18812', 'backup': True}], 'health': {'enabled': False}}
s, j = call('POST', '/api/plus/edge', {'config': cfg, 'server_ids': []}); ck('未选节点被拒', s == 400, (s, j))
s, j = call('POST', '/api/plus/edge', {'config': dict(cfg, backends=[{'addr': 'bad addr;'}]), 'server_ids': [nid]}); ck('非法后端被拒且不入库', s == 400, (s, j))
s, j = call('POST', '/api/plus/edge', {'config': cfg, 'server_ids': [nid]}); ck('创建并下发', s == 200 and j['nodes'][0]['ok'], (s, j))
eid = j.get('id')
s, j = call('GET', '/api/plus/edge'); row = [e for e in j['edges'] if e['id'] == eid]
ck('列表显示节点已生效', s == 200 and len(j['edges']) == 1 and row and row[0]['nodes'][0]['ok'], j)
cfg['cache'] = {'enabled': True, 'default_minutes': 5}
s, j = call('PUT', f'/api/plus/edge/{eid}', {'config': cfg, 'server_ids': [nid]}); ck('修改并重新下发', s == 200, (s, j))
s, j = call('POST', f'/api/plus/edge/{eid}/purge', {'urls': []}); ck('清缓存下发到节点', s == 200 and j['nodes'][0]['ok'], (s, j))
s, j = call('POST', f'/api/plus/edge/{eid}/purge', {'urls': ['not-a-url']}); ck('非法 URL 被拒', s == 400, (s, j))
s, j = call('GET', f'/api/plus/edge/{eid}/stats'); ck('统计', s == 200 and j['nodes'][0]['ok'], (s, j))
s, j = call('DELETE', f'/api/plus/edge/{eid}'); ck('删除并撤下', s == 200 and not j['unreachable'], (s, j))
s, j = call('GET', '/api/plus/edge'); ck('列表已空', s == 200 and j['edges'] == [], j)
# 面板自带的更新：能下载到的只有原版程序，面板和节点都要拒绝
for path, body in (('/api/update/apply', {'target_version': 'v9.9.9'}), ('/api/update/fleet', {'target_version': 'v9.9.9', 'halt_on_failure': True, 'include_panel': True})):
    s, j = call('POST', path, body); ck(f'{path} 被拒并说明原因', s == 409 and 'Plus 功能会全部消失' in str(j), (s, j))
s, j = call('GET', '/api/update/status'); ck('没有更新在进行', s == 200 and j['state'] != 'in_flight', (s, j))
# Pages
import zipfile, io as _io, base64
buf = _io.BytesIO(); z = zipfile.ZipFile(buf, 'w'); z.writestr('site/index.html', '<h1>via panel</h1>'); z.close()
s, j = call('POST', '/api/plus/pages', {'name': 'API 页面', 'domains': ['pagesapi.dockpanel.test']}); ck('创建 Pages 项目', s == 200 and j.get('ok'), (s, j))
pid = j['view']['project']['id']
s, j = call('POST', f'/api/plus/pages/{pid}/deploy', {'zip_b64': base64.b64encode(buf.getvalue()).decode(), 'note': 'e2e'}); ck('经面板上传 zip 发布', s == 200 and j['deployment']['n'] == 1, (s, j))
s, j = call('GET', '/api/plus/pages'); v = [x for x in j['projects'] if x['project']['id'] == pid]
ck('项目显示线上版本 #1', s == 200 and v and v[0]['current'] == 1, j)
s, j = call('POST', f'/api/plus/pages/{pid}/deploy', {}); ck('无内容的发布被拒', s == 422, (s, j))
s, j = call('DELETE', f'/api/plus/pages/{pid}'); ck('删除 Pages 项目', s == 200, (s, j))
s, j = call('DELETE', f'/api/sites/{sid}', None, 300); ck('删除测试站点', s in (200, 204), (s, j))
summary()
