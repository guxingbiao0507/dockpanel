"""Nginx 防火墙和网站监控报表走面板接口：参数、归属和审计。细节在节点测试 t13_traffic 里。"""
import os, time
from lib import call, login, ck, summary
D = 'php83.dockpanel.test'
login()
c, w = call('GET', '/api/plus/waf'); before = w.get('global')
ck('读取防火墙', c == 200 and any(s['domain'] == D for s in w['sites']), w)
was = next(s for s in w['sites'] if s['domain'] == D)
try:
    c, r = call('PUT', '/api/plus/waf/site/' + D, {'enabled': True}); ck('单独打开一个网站', c == 200, r)
    c, r = call('PUT', '/api/plus/waf', {**before, 'sqli': True, 'uri_black': ['(unclosed']}); ck('nginx 不接受的规则说出原因', c == 422 and 'unclosed' in str(r), (c, r))
    c, r = call('POST', '/api/plus/waf/ip/ban', {'ip': '203.0.113.77'}); ck('封禁 IP，告诉对哪些网站生效', c == 200 and D in r.get('covered', []), r)
    c, r = call('GET', '/api/plus/waf'); ck('进了黑名单', '203.0.113.77' in r['global']['ip_black'], r['global'])
    c, r = call('POST', '/api/plus/waf/ip/unban', {'ip': '203.0.113.77'}); ck('解封', c == 200, r)
    c, r = call('GET', '/api/activity?limit=50&offset=0'); text = str(r)
    ck('封禁和解封都有审计', c == 200 and 'plus.waf.ban' in text and 'plus.waf.unban' in text and '203.0.113.77' in text, text[:300])
finally:
    call('PUT', '/api/plus/waf/site/' + D, {'enabled': was['enabled']}); call('PUT', '/api/plus/waf', before)
c, r = call('GET', '/api/plus/waf/report?days=1'); ck('拦截报表', c == 200 and len(r['series']) == 24, r)
c, r = call('GET', '/api/plus/monitor?days=7'); ck('报表总览', c == 200 and 'pv' in r['totals'], r)
c, r = call('GET', f'/api/plus/monitor/site/{D}?days=1&back=1'); ck('单个网站的昨日报表', c == 200 and r['from'] == r['to'], r)
c, r = call('GET', f'/api/plus/monitor/site/{D}/log?q=a%26limit%3D1&limit=5'); ck('搜索内容原样传到节点', c == 200 and isinstance(r.get('rows'), list), r)
c, r = call('GET', '/api/plus/geo'); ck('归属地库的状态和地区列表', c == 200 and len(r['provinces']) == 34 and len(r['countries']) > 200, str(r)[:300])
c, r = call('GET', '/api/plus/geo/lookup?ip=8.8.8.8'); ck('查询 IP 归属地', c == 200 and '美国' in r['geo'] or c == 409, (c, r))
c, r = call('PUT', '/api/plus/waf', {**before, 'region_mode': 'deny', 'region_list': ['XX']}); ck('不存在的地区说出是哪个', c == 400 and 'XX' in str(r), (c, r))
for bad in ('..%2f..%2fetc', 'a%3Fb'):
    c, r = call('GET', f'/api/plus/monitor/site/{bad}'); ck(f'不合法的域名被拒绝 {bad}', c == 400, (c, r))
summary()
