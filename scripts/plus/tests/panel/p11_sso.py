"""单点登录：对着一个会说谎的登录服务走完整流程，看该进的进得来、不该进的进不来，以及绑定、两步验证、设置的保管。
SAML 和 LDAP 要真的服务端才能测全，见 ../sso/authentik.py；这里只核对它们的设置检查。"""
import base64, hashlib, hmac, http.cookiejar, json, os, secrets, socket, struct, sys, threading, time, urllib.error, urllib.parse, urllib.request
from lib import BASE, HERE, WORK, call, ck, db, login, serve, session, stop, summary
import lib
PORT = 18391; IDP = f'http://127.0.0.1:{PORT}'; TAG = 'dpplus-'
PW = secrets.token_urlsafe(18) + '!9a'
mail = lambda n: f'{TAG}idp-{n}@dockpanel.test'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a): return None


class Browser:
    """cookie 自己存；跳转由测试一步步跟，好在中途动手脚。"""
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)

    def go(self, url, method='GET', body=None):
        if url.startswith('/'): url = BASE + url
        r = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest'})
        try: x = self.op.open(r, timeout=30)
        except urllib.error.HTTPError as e: x = e
        raw = x.read().decode('utf-8', 'replace')
        try: raw = json.loads(raw)
        except ValueError: pass
        return x.status, x.headers.get('Location') or '', raw

    def walk(self, url):
        """跟着跳转走到面板的页面为止，返回 (页面, 带回来的话)。"""
        for _ in range(8):
            code, loc, body = self.go(url)
            if code not in (302, 303): return f'{code}', body
            if loc.startswith('/') and not loc.startswith('/api/'): return loc, self.news()
            url = loc
        return '跳转太多', None

    def news(self):
        c = next((c for c in self.jar if c.name == 'dpp_sso_news'), None)
        return json.loads(urllib.parse.unquote(c.value)) if c else {}

    def me(self):
        c, _, j = self.go('/api/auth/me'); return j if c == 200 else None


def idp(user=None, **lie):
    r = urllib.request.Request(IDP + '/set', json.dumps({'user': user or {}, 'lie': lie}).encode()); urllib.request.urlopen(r, timeout=10).read()


def who(n, **more): return {'sub': 'id-' + n, 'email': mail(n), **more}


def enter(slug='oidc'):
    b = Browser(); page, news = b.walk(f'/api/plus/sso/{TAG}{slug}/start'); return b, page, news or {}


def totp(secret):
    k = base64.b32decode(secret + '=' * (-len(secret) % 8)); h = hmac.new(k, struct.pack('>Q', int(time.time()) // 30), hashlib.sha1).digest(); o = h[-1] & 15
    return f'{(struct.unpack(">I", h[o:o + 4])[0] & 0x7fffffff) % 10 ** 6:06d}'


def users(): return {u['email']: u for u in call('GET', '/api/users')[1] if u['email'].startswith(TAG + 'idp-')}


def make(n):
    c, j = call('POST', '/api/users', {'email': mail(n), 'password': PW, 'role': 'user'}); return next((u for u in users().values() if u['email'] == mail(n)), {'id': None, 'why': (c, j)})


def providers(): return call('GET', '/api/plus/sso-config')[1]['providers']


def save(slug, kind, config, secret=None, pid=None, name='测试登录', enabled=True):
    b = {'slug': TAG + slug, 'kind': kind, 'name': name, 'enabled': enabled, 'config': config, 'secret': secret}
    return call('PUT', f'/api/plus/sso-config/{pid}', b) if pid else call('POST', '/api/plus/sso-config', b)


def directory(rc):
    """最小的 LDAP 服务：登录一律成功，查询一律不给结果、只回错误码 rc。返回端口。"""
    s = socket.create_server(('127.0.0.1', 0)); s.settimeout(60)
    def run():
        try: c, _ = s.accept()
        except OSError: return
        with c, s:
            while m := c.recv(8192):
                i = 2 + (m[1] & 127 if m[1] & 128 else 0); n = m[i + 1]; mid, op = m[i:i + 2 + n], m[i + 2 + n]      # 消息编号、操作类型
                if op == 0x42: return
                body = mid + bytes([0x61 if op == 0x60 else 0x65, 7, 10, 1, 0 if op == 0x60 else rc, 4, 0, 4, 0]); c.sendall(bytes([0x30, len(body)]) + body)
    threading.Thread(target=run, daemon=True).start(); return s.getsockname()[1]


login()
if any(p['slug'].startswith(TAG) for p in providers()) or users(): sys.exit('上次的测试没有清理干净：还有 dpplus- 开头的登录方式或账号')
before = call('GET', '/api/settings')[1].get('base_url', '')
mock = serve(sys.executable, HERE + '/idpmock.py', str(PORT), WORK, ready=IDP + '/keys')
OIDC = {'issuer': IDP + '/.well-known/openid-configuration', 'client_id': 'panel', 'allow_http': True}
try:
    print('[1] 设置')
    call('PUT', '/api/settings', {'base_url': BASE})
    c, j = save('oidc', 'oidc', {**OIDC, 'allow_http': False}, 'mock-secret'); ck('不加密的地址默认不收', c == 400 and 'http' in str(j), (c, j))
    c, j = save('Bad/slug', 'oidc', OIDC, 'mock-secret'); ck('不合法的标识不收', c == 400, (c, j))
    c, j = save('x', 'ldap', {'url': 'ldap://ldap.invalid', 'base_dn': 'dc=x'}); ck('明文 LDAP 默认不收', c == 400, (c, j))
    c, j = save('x', 'ldap', {'url': 'ldaps://ldap.invalid', 'base_dn': 'dc=x', 'match_email': 'verified'}); ck('LDAP 不能选「已验证的邮箱」', c == 400, (c, j))
    c, j = save('x', 'saml', {'metadata_xml': '<a/>'}); ck('不是元数据的 XML 不收', c == 400, (c, j))
    c, j = save('oidc', 'oidc', OIDC, 'mock-secret'); ck('保存 OIDC', c == 200, (c, j)); oid = j.get('id')
    c, j = save('oidc', 'oidc', OIDC, 'mock-secret'); ck('同一个标识不能用两次', c == 400, (c, j))
    c, j = save('plain', 'oauth2', {**OIDC, 'issuer': '', 'auth_url': IDP + '/authorize', 'token_url': IDP + '/token', 'userinfo_url': IDP + '/userinfo', 'attr_id': 'sub', 'create': True, 'admin_groups': ['top'], 'sync_role': True}, 'mock-secret'); ck('保存 OAuth 2.0', c == 200, (c, j)); plain = j.get('id')
    for rc, good in ((0, True), (32, False), (50, False)):
        c, j = save('dir', 'ldap', {'url': f'ldap://127.0.0.1:{directory(rc)}', 'base_dn': 'dc=x', 'bind_dn': 'cn=r', 'allow_http': True}, 'pw'); did = j.get('id')
        c, j = call('POST', f'/api/plus/sso-config/{did}/test', {}); ck(f'LDAP 查询返回 {rc}：' + ('算通过' if good else '如实报错，不说成「没有这个人」'), (c == 200) if good else (c == 502 and 'Base DN' in str(j)), (c, j)); call('DELETE', f'/api/plus/sso-config/{did}')
    p = next(p for p in providers() if p['id'] == oid)
    ck('密钥不会再显示出来', p['has_secret'] and 'mock-secret' not in json.dumps(providers()), p)
    ck('密钥在数据库里是加密的', db(f"SELECT CASE WHEN secret LIKE '%mock-secret%' OR secret = '' THEN 'plain' ELSE 'sealed' END FROM plus_sso_providers WHERE id = '{oid}'") == 'sealed')
    ck('粘贴完整的配置地址也认', p['config']['issuer'].rstrip('/') == IDP, p['config']['issuer'])
    c, j = save('oidc', 'oidc', {**OIDC, 'issuer': 'https://elsewhere.invalid'}, pid=oid); ck('改服务地址要重新填密钥', c == 400 and '密钥' in str(j), (c, j))
    for i, n in ((oid, 'OIDC'), (plain, 'OAuth 2.0')): c, j = call('POST', f'/api/plus/sso-config/{i}/test', {}); ck(f'测试按钮：{n} 的密钥正确', c == 200 and 'Secret 正确' in str(j), (c, j))
    save('oidc', 'oidc', OIDC, 'wrong', pid=oid); c, j = call('POST', f'/api/plus/sso-config/{oid}/test', {}); ck('测试按钮：密钥不对会说出来', c == 502 and 'Client Secret' in str(j), (c, j))
    c, j = save('oidc', 'oidc', OIDC, 'mock-secret', pid=oid); ck('改回来', c == 200, (c, j))
    c, j = session()('GET', '/api/plus/sso'); ck('登录页看得到名称，看不到设置', c == 200 and {'slug': TAG + 'oidc', 'name': '测试登录', 'kind': 'oidc'} in j['providers'], (c, j))

    print('[2] 谁能进来')
    idp(who('new')); b, page, news = enter(); ck('没开自动创建：不认识的人进不来', page == '/login' and '自动创建' in str(news) and not b.me() and not users(), (page, news))
    save('oidc', 'oidc', {**OIDC, 'create': True, 'admin_groups': ['boss'], 'allow_groups': ['staff', 'boss'], 'sync_role': True}, pid=oid)
    b, page, news = enter(); ck('不在允许的用户组：进不来', page == '/login' and '用户组' in str(news) and not users(), (page, news))
    idp(who('new', groups=['staff'])); b, page, news = enter(); m = b.me(); ck('在组里：建账号并登录', page == '/' and m and m['email'] == mail('new') and m['role'] == 'user', (page, news, m))
    idp(who('new', groups=['staff'], email=mail('moved'))); b, page, news = enter(); m2 = b.me(); ck('对方改了邮箱，仍是同一个账号', page == '/' and m2 and m2['id'] == m['id'], (page, news, m2))
    idp(who('new', groups=['boss'])); b, page, news = enter(); m2 = b.me(); ck('进了管理员组：升为管理员', m2 and m2['role'] == 'admin', (page, news, m2))
    old = b; idp(who('new', groups=['staff'])); b, page, news = enter(); m2 = b.me(); ck('离开管理员组：降回普通用户', m2 and m2['role'] == 'user', (page, news, m2)); ck('原来的管理员会话已失效', not old.me())
    idp(who('plain')); b, page, news = enter('plain'); m2 = b.me(); ck('OAuth 2.0 也能建账号并登录', page == '/' and m2 and m2['email'] == mail('plain'), (page, news, m2))

    print('[3] 不对的回答一律不收')
    good = who('new', groups=['staff']); t = int(time.time())
    for what, lie in (('签名不是它的', {'key': 'bad'}), ('发给别的应用的', {'claims': {'aud': 'other'}}), ('别的登录服务签发的', {'claims': {'iss': 'https://evil.invalid'}}), ('过期的', {'claims': {'exp': t - 3600, 'iat': t - 7200}}),
                      ('不是这次登录的（nonce）', {'claims': {'nonce': 'x'}}), ('不是这次登录的（state）', {'state': 'x'}), ('用户信息说的是另一个人', {'userinfo': {'sub': 'someone'}}), ('用户点了拒绝', {'deny': 1})):
        idp(good, **lie); b, page, news = enter(); ck(what, page == '/login' and news.get('error') and not b.me(), (page, news))
    idp(good); a = Browser(); c, loc, _ = a.go(f'/api/plus/sso/{TAG}oidc/start'); c, back, _ = a.go(loc)
    v = Browser(); page, news = v.walk(back); ck('把自己的回调地址发给别人，别人不会登录成你', page == '/login' and not v.me(), (page, news))
    page, _ = a.walk(back.replace('/dpplus-oidc/', '/dpplus-plain/')); ck('换到另一个登录方式的地址也不行', page == '/login' and not a.me(), page)

    print('[4] 已有的账号')
    # 管理员测试账号经用户组升上去、收尾时再降下来：面板不让管理员改动别的管理员
    owner = make('owner'); idp(who('boss', email_verified=True)); enter('plain'); boss = users().get(mail('boss'), {'id': None})
    c, j = call('PUT', f'/api/users/{boss["id"]}', {'password': PW}); idp(who('boss', groups=['top'])); b, page, news = enter('plain')
    ck('建好测试账号', owner['id'] and c == 200 and b.me() and b.me()['role'] == 'admin', (owner, boss, c, j, page, news))
    cfg = {**OIDC, 'create': True, 'match_email': 'off'}; save('oidc', 'oidc', cfg, pid=oid)
    idp(who('owner', email_verified=True)); b, page, news = enter(); ck('默认不按邮箱匹配', page == '/login' and '绑定' in str(news), (page, news))
    save('oidc', 'oidc', {**cfg, 'match_email': 'verified'}, pid=oid)
    idp(who('owner')); b, page, news = enter(); ck('只认已验证的邮箱时，没验证的进不来', page == '/login', (page, news))
    idp(who('boss', email_verified=True)); b, page, news = enter(); ck('管理员账号从不按邮箱匹配', page == '/login' and '绑定' in str(news), (page, news))
    idp(who('owner', email_verified=True)); b, page, news = enter(); m = b.me(); ck('已验证的邮箱直接进入原账号', page == '/' and m and m['id'] == owner['id'], (page, news, m))
    idp({**who('owner', email_verified=True), 'sub': 'id-thief'}); b, page, news = enter(); ck('同一邮箱的另一个身份进不来', page == '/login', (page, news))
    call('POST', f'/api/users/{owner["id"]}/toggle-suspend'); idp(who('owner', email_verified=True)); b, page, news = enter(); ck('停用的账号进不来', page == '/login' and '停用' in str(news), (page, news))

    print('[5] 自己绑定')
    save('oidc', 'oidc', OIDC, pid=oid)
    b = Browser(); c, _, j = b.go('/api/auth/login', 'POST', {'email': mail('boss'), 'password': PW}); ck('管理员测试账号用密码登录', c == 200, (c, j))
    link = f'/api/plus/sso/{TAG}oidc/link'; idp(who('boss-at-idp'))
    c, _, j = b.go(link, 'POST', {}); ck('绑定要先证明是本人', c == 403 and j.get('code') == 'reauth_required' and 'password' in j.get('methods', []), (c, j))
    c, _, j = b.go(link, 'POST', {'current_password': PW}); ck('密码对了才给跳转地址', c == 200 and j.get('url', '').startswith(IDP), (c, j))
    c, back, _ = b.go(j['url']); x = Browser(); page, news = x.walk(back); ck('绑定的回调只对本人的浏览器有效', page != '/' and not x.me(), (page, news))
    page, news = b.walk(back); ck('绑定完成，回到账号页', page == '/account' and '已绑定' in str(news), (page, news))
    n, page, news = enter(); m = n.me(); ck('以后可以直接用它登录管理员账号', page == '/' and m and m['id'] == boss['id'], (page, news, m))
    c, _, j = b.go('/api/plus/sso-mine'); mine = next((p for p in j['providers'] if p['slug'] == TAG + 'oidc'), {}); ck('账号页看得到绑定', mine.get('linked') and mine['linked']['email'] == mail('boss-at-idp'), j)
    c, j = call('GET', f'/api/plus/sso-config/{oid}/links'); ck('管理页列出谁绑定了', any(l['user'] == mail('boss') and l['how'] == 'self' for l in j.get('links', [])), (c, j))
    c, _, s = b.go('/api/auth/2fa/setup', 'POST', {}); c, _, j = b.go('/api/auth/2fa/enable', 'POST', {'code': totp(s['secret'])}); ck('给它开两步验证', c == 200, c)
    n, page, news = enter(); ck('开了两步验证：还不算登录', page == '/login' and news.get('twofa') and not n.me(), (page, list(news)))
    time.sleep(31 - time.time() % 30)       # 同一个验证码只能用一次，等下一个
    c, _, j = n.go('/api/auth/2fa/verify', 'POST', {'temp_token': news.get('twofa'), 'code': totp(s['secret'])}); ck('输入验证码后才进来', c == 200 and n.me(), (c, j))
    c, _, j = n.go('/api/auth/change-password', 'POST', {'current_password': PW, 'new_password': PW + 'x'}); c, j = call('GET', f'/api/plus/sso-config/{oid}/links'); ck('改密码会清掉自己加的绑定', not any(l['user'] == mail('boss') for l in j.get('links', [])), j)
    b, page, news = enter(); ck('之后用它登录不进来', page == '/login' and not b.me(), (page, news))

    print('[6] 管理')
    idp(who('plain')); b, page, _ = enter('plain'); ck('自动建的账号还能登录', b.me(), page)
    c, _, j = b.go(f'/api/plus/sso/{TAG}plain/link', 'DELETE'); ck('没有密码的账号不能把唯一的入口解除', c == 400 and '密码' in str(j), (c, j))
    c, loc, _ = b.go(f'/api/auth/oauth/sso-{TAG}plain'); ck('「重新登录」会去对的地方', loc == f'/api/plus/sso/{TAG}plain/start', (c, loc))
    lid = next(l['id'] for l in call('GET', f'/api/plus/sso-config/{plain}/links')[1]['links'] if l['user'] == mail('plain'))
    c, j = call('DELETE', f'/api/plus/sso-link/{lid}'); ck('管理员解除绑定，同时让他下线', c == 200 and not b.me(), (c, j))
    idp(who('boss')); enter('plain'); ck('管理员测试账号降回普通用户', users()[mail('boss')]['role'] == 'user')
    idp(who('late')); late, page, _ = enter('plain'); ck('再进来一个人', late.me(), page)
    how = {l['user']: l['how'] for l in call('GET', f'/api/plus/sso-config/{plain}/links')[1]['links']}; ck('没人担保的邮箱会标出来', how.get(mail('late')) == 'claim', how)
    c, j = call('PUT', f'/api/users/{users()[mail("late")]["id"]}', {'password': PW}); how = {l['user'] for l in call('GET', f'/api/plus/sso-config/{plain}/links')[1]['links']}; ck('这样的账号设了密码后，原来的绑定失效', c == 200 and mail('late') not in how, (c, j, how))
    idp(who('last', email_verified=True)); late, page, _ = enter('plain'); ck('最后一个人进来', late.me(), page)
    p = next(p for p in providers() if p['id'] == plain); save('plain', 'oauth2', p['config'], pid=plain, enabled=False)
    ck('停用登录方式后，用它进来的人立即下线', not late.me())
    b, page, news = enter('plain'); ck('停用的登录方式不能用，登录页也不显示', page == '/login' and TAG + 'plain' not in str(session()('GET', '/api/plus/sso')[1]), (page, news))
    c, logs = call('GET', '/api/activity?action=auth.sso&limit=100'); acts = {l['action'] for l in logs} if isinstance(logs, list) else set(); ck('登录、绑定、被拒、改角色都有记录', {'auth.sso_login', 'auth.sso_link', 'auth.sso_denied', 'auth.sso_role', 'auth.sso_register'} <= acts, acts)
finally:
    if users().get(mail('boss'), {}).get('role') == 'admin': idp(who('boss')); enter('plain')
    if users().get(mail('new'), {}).get('role') == 'admin': idp(who('new', groups=['staff'])); enter()
    stop(mock)
    for p in providers():
        if p['slug'].startswith(TAG): call('DELETE', f'/api/plus/sso-config/{p["id"]}')
    for u in users().values(): call('DELETE', f'/api/users/{u["id"]}')
    call('PUT', '/api/settings', {'base_url': before})
    for f in ('idp.pem', 'other.pem'):
        if os.path.exists(f'{WORK}/{f}'): os.remove(f'{WORK}/{f}')
    ck('测试建的都清掉了', not users() and not any(p['slug'].startswith(TAG) for p in providers()))
summary()
