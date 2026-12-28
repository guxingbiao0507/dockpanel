"""用真实的 authentik 验证单点登录：OIDC、OAuth 2.0、SAML、LDAP 四种格式各走一遍完整登录。

只在测试节点上运行，要有一个专门用来测试的 authentik（会在里面建 dpplus- 开头的用户、组和应用）。环境变量：
  AK_URL    authentik 的地址，测试节点要能访问        AK_TOKEN  管理员的 API 令牌
  AK_LDAP   LDAP outpost 的地址（主机名），不填就跳过 LDAP
  AK_LDAP_TOKEN_FILE  把 outpost 的启动令牌写到这个文件，然后退出（第一次准备时用）
"""
import html, http.cookiejar, json, os, re, secrets, sys, time, urllib.error, urllib.parse, urllib.request
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'panel'))
import lib
from lib import BASE, call, ck, login, session, summary

AK = os.environ['AK_URL'].rstrip('/'); TOKEN = os.environ['AK_TOKEN']
TAG = 'dpplus-'; DN = 'dc=dpplus,dc=test'
PW = secrets.token_urlsafe(18)      # 测试用户的密码，每次换新的，不打印


def ak(method, path, body=None, ok=(200, 201, 204)):
    r = urllib.request.Request(f'{AK}/api/v3/{path}', method=method, data=None if body is None else json.dumps(body).encode(), headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(r, timeout=60) as x: raw = x.read(); return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e: sys.exit(f'authentik {method} {path}: {e.code} {e.read()[:500]}')


def one(path, **q):
    r = ak('GET', path + '?' + urllib.parse.urlencode(q))['results']
    return r[0] if r else None


def ensure(path, body, key='pk', **q):
    """有就更新，没有就建，重复运行不会越建越多。"""
    old = next((x for x in ak('GET', path + '?' + urllib.parse.urlencode(q))['results'] if all(str(x.get(k)) == str(v) for k, v in q.items())), None)
    return ak('PATCH', f'{path}{old[key]}/', body) if old else ak('POST', path, body)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a): return None


class Browser:
    """一个只跟着跳转走的浏览器：cookie 按站点存，跳到哪一步由调用者看。"""
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)
        # 另一个站点提交过来的表单，浏览器不会带上 SameSite=Lax 的 cookie
        self.bare = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)

    def go(self, url, data=None, headers=None, bare=False):
        h = dict(headers or {})
        tok = next((c.value for c in self.jar if c.name == 'authentik_csrf'), None)
        if url.startswith(AK) and tok: h['X-authentik-CSRF'] = tok
        r = urllib.request.Request(url, data=data, headers=h)
        try: x = (self.bare if bare else self.op).open(r, timeout=60)
        except urllib.error.HTTPError as e: x = e
        return x.status if hasattr(x, 'status') else x.code, x.headers.get('Location'), x.read().decode('utf-8', 'replace')

    def flow(self, slug, query, user):
        """替用户走完 authentik 的一个流程页面，返回它最后要去的地方。"""
        url = f'{AK}/api/v3/flows/executor/{slug}/?' + urllib.parse.urlencode({'query': query}); body = None
        for _ in range(12):
            code, loc, text = self.go(url, None if body is None else json.dumps(body).encode(), {'Content-Type': 'application/json', 'Accept': 'application/json'})
            if code in (301, 302, 303): url, body = urllib.parse.urljoin(url, loc), None; continue
            try: j = json.loads(text)
            except ValueError: raise RuntimeError(f'authentik 流程 {slug}: {code} {text[:200]}')
            c = j.get('component'); body = None
            if c == 'xak-flow-redirect': return 'go', urllib.parse.urljoin(AK, j['to'])
            if c == 'ak-stage-autosubmit': return 'post', (j['url'], j['attrs'])
            if c == 'ak-stage-identification': body = {'component': c, 'uid_field': user, **({'password': PW} if j.get('password_fields') else {})}
            elif c == 'ak-stage-password': body = {'component': c, 'password': PW}
            elif c == 'ak-stage-user-login': body = {'component': c, 'remember_me': False}
            elif c == 'ak-stage-consent': body = {'component': c, 'token': j.get('token')}
            else: raise RuntimeError(f'authentik 流程 {slug} 停在 {c}: {text[:300]}')
        raise RuntimeError('authentik 流程没有走完')

    def signin(self, start, user, watch=None):
        """从 start 出发，在 authentik 用 user 登录，直到回到面板的页面。返回 (最后停在的页面, 面板带回来的话)。"""
        url, data, bare = start, None, False
        for _ in range(25):
            if watch is not None: watch.append(url)
            u = urllib.parse.urlsplit(url)
            if url.startswith(BASE) and not u.path.startswith('/api/'): return u.path, self.news()
            m = re.match(r'/if/flow/([^/]+)/', u.path) if url.startswith(AK) else None
            if m:
                kind, to = self.flow(m[1], u.query, user)
                if kind == 'go': url, data, bare = to, None, False
                else: url, data, bare = to[0], urllib.parse.urlencode(to[1]).encode(), True
                continue
            code, loc, text = self.go(url, data, bare=bare); data, bare = None, False
            form = re.search(r'<form[^>]*method="post"[^>]*action="([^"]+)"', text, re.I) if code == 200 else None
            if form:        # 一打开就自动提交的页面
                url = html.unescape(form[1]); bare = True
                data = urllib.parse.urlencode({html.unescape(n): html.unescape(v) for n, v in re.findall(r'<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"', text, re.S)}).encode(); continue
            if code not in (301, 302, 303, 307): raise RuntimeError(f'停在 {url[:200]}: {code} {text[:300]}')
            url = urllib.parse.urljoin(url, loc)
        raise RuntimeError('跳转太多')

    def news(self):
        c = next((c for c in self.jar if c.name == 'dpp_sso_news'), None)
        return json.loads(urllib.parse.unquote(c.value)) if c else None

    def me(self):
        code, _, text = self.go(BASE + '/api/auth/me')
        return json.loads(text) if code == 200 else None


print('[0] 准备 authentik 里的用户和应用')
flow = lambda s: one('flows/instances/', slug=s)['pk']
AUTHZ, BYE, LOGIN = flow('default-provider-authorization-implicit-consent'), flow('default-provider-invalidation-flow'), flow('default-authentication-flow')
groups = {g: ensure('core/groups/', {'name': TAG + g}, name=TAG + g)['pk'] for g in ('staff', 'admins')}
people = {'alice': ['staff'], 'bob': ['staff', 'admins'], 'carol': []}
pk = {}
for u, gs in people.items():
    x = ensure('core/users/', {'username': TAG + u, 'name': u, 'email': f'{TAG}ak-{u}@dockpanel.test', 'path': 'dpplus', 'groups': [groups[g] for g in gs]}, username=TAG + u)
    pk[u] = x['pk']; ak('POST', f'core/users/{x["pk"]}/set_password/', {'password': PW})
maps = {m.get('managed'): m['pk'] for m in ak('GET', 'propertymappings/all/?page_size=200')['results']}
scopes = [maps['goauthentik.io/providers/oauth2/scope-' + s] for s in ('openid', 'email', 'profile')]
saml = [v for k, v in maps.items() if k and k.startswith('goauthentik.io/providers/saml/')]
cert = one('crypto/certificatekeypairs/', name='authentik Self-signed Certificate')['pk']
own = lambda slug: f'{BASE}/api/plus/sso/{slug}'


def app(name, provider): ensure('core/applications/', {'name': TAG + name, 'slug': TAG + name, 'provider': provider}, key='slug', slug=TAG + name)


def oauth(name):
    p = ensure('providers/oauth2/', {'name': TAG + name, 'authorization_flow': AUTHZ, 'invalidation_flow': BYE, 'client_type': 'confidential', 'signing_key': cert, 'property_mappings': scopes,
        'grant_types': ['authorization_code'], 'sub_mode': 'user_uuid', 'redirect_uris': [{'matching_mode': 'strict', 'url': own(TAG + name) + '/callback'}]}, name=TAG + name)
    app(name, p['pk']); return p


oidc_p, plain_p = oauth('oidc'), oauth('oauth')
saml_p = ensure('providers/saml/', {'name': TAG + 'saml', 'authorization_flow': AUTHZ, 'invalidation_flow': BYE, 'acs_url': own(TAG + 'saml') + '/acs', 'audience': own(TAG + 'saml') + '/metadata', 'sp_binding': 'post',
    'signing_kp': cert, 'sign_assertion': True, 'sign_response': True, 'property_mappings': saml}, name=TAG + 'saml')
app('saml', saml_p['pk'])

LDAP = os.environ.get('AK_LDAP'); wait_ldap = os.environ.get('AK_LDAP_TOKEN_FILE')
if LDAP or wait_ldap:
    host = LDAP or os.environ.get('AK_LDAP_NAME', 'dpplus-sso-ldap')
    kp = one('crypto/certificatekeypairs/', name=TAG + 'ldap') or ak('POST', 'crypto/certificatekeypairs/generate/', {'common_name': TAG + 'ldap', 'subject_alt_name': host, 'validity_days': 365})
    ldap_p = ensure('providers/ldap/', {'name': TAG + 'ldap', 'authorization_flow': LOGIN, 'invalidation_flow': BYE, 'base_dn': DN, 'certificate': kp['pk'], 'tls_server_name': host, 'search_mode': 'direct', 'bind_mode': 'direct'}, name=TAG + 'ldap')
    app('ldap', ldap_p['pk'])
    reader = ensure('core/users/', {'username': TAG + 'reader', 'name': 'reader', 'path': 'dpplus', 'type': 'service_account'}, username=TAG + 'reader')
    ak('POST', f'core/users/{reader["pk"]}/set_password/', {'password': PW})
    role = ensure('rbac/roles/', {'name': TAG + 'reader'}, name=TAG + 'reader')
    ak('POST', f'rbac/permissions/assigned_by_roles/{role["pk"]}/assign/', {'permissions': ['authentik_providers_ldap.search_full_directory'], 'model': 'authentik_providers_ldap.ldapprovider', 'object_pk': str(ldap_p['pk'])})
    ak('POST', f'rbac/roles/{role["pk"]}/add_user/', {'pk': reader['pk']})
    out = ensure('outposts/instances/', {'name': TAG + 'ldap', 'type': 'ldap', 'providers': [ldap_p['pk']], 'config': {'authentik_host': AK, 'log_level': 'info'}}, name=TAG + 'ldap')
    if wait_ldap:
        key = ak('GET', f'core/tokens/{out["token_identifier"]}/view_key/')['key']
        fd = os.open(wait_ldap, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, f'AUTHENTIK_HOST={AK}\nAUTHENTIK_INSECURE=true\nAUTHENTIK_TOKEN={key}\n'.encode()); os.close(fd)
        sys.exit(0)

login()
c, st = call('GET', '/api/settings'); before = st.get('base_url', '')
c, old = call('GET', '/api/plus/sso-config')
for p in old['providers']:
    if p['slug'].startswith(TAG): call('DELETE', f'/api/plus/sso-config/{p["id"]}')
mails = {u: f'{TAG}ak-{u}@dockpanel.test' for u in people}


def users(): return {u['email']: u for u in call('GET', '/api/users')[1] if u['email'] in mails.values()}


def clear():
    for u in users().values(): call('DELETE', f'/api/users/{u["id"]}')


def add(kind, name, config, secret=None):
    c, j = call('POST', '/api/plus/sso-config', {'slug': TAG + name, 'kind': kind, 'name': 'AK ' + name, 'enabled': True, 'config': {'allow_http': True, **config}, 'secret': secret})
    ck(f'保存 {name}', c == 200, (c, j)); return next((p['id'] for p in call('GET', '/api/plus/sso-config')[1]['providers'] if p['slug'] == TAG + name), None)


rules = {'create': True, 'role': 'user', 'allow_groups': [TAG + 'staff'], 'admin_groups': [TAG + 'admins'], 'sync_role': True}
made = {}
try:
    clear()
    c, j = call('PUT', '/api/settings', {'base_url': BASE}); ck('设置面板地址', c == 200, (c, j))
    issuer = f'{AK}/application/o/{TAG}oidc/'
    made['oidc'] = add('oidc', 'oidc', {**rules, 'issuer': issuer, 'client_id': oidc_p['client_id'], 'scopes': 'openid email profile'}, oidc_p['client_secret'])
    made['oauth'] = add('oauth2', 'oauth', {**rules, 'auth_url': f'{AK}/application/o/authorize/', 'token_url': f'{AK}/application/o/token/', 'userinfo_url': f'{AK}/application/o/userinfo/',
        'client_id': plain_p['client_id'], 'scopes': 'openid email profile', 'attr_id': 'sub'}, plain_p['client_secret'])
    made['saml'] = add('saml', 'saml', {**rules, 'metadata_url': f'{AK}/application/saml/{TAG}saml/metadata/'})
    if LDAP:
        pem = ak('GET', f'crypto/certificatekeypairs/{kp["pk"]}/view_certificate/')['data']
        base_cfg = {**rules, 'bind_dn': f'cn={TAG}reader,ou=users,{DN}', 'base_dn': DN}
        made['ldap'] = add('ldap', 'ldap', {**base_cfg, 'url': f'ldap://{LDAP}:3389'}, PW)
        made['ldaps'] = add('ldap', 'ldaps', {**base_cfg, 'url': f'ldaps://{LDAP}:6636', 'ca_pem': pem, 'allow_http': False}, PW)
    for k, i in made.items():
        c, j = call('POST', f'/api/plus/sso-config/{i}/test', {'user': TAG + 'alice' if k.startswith('ldap') else ''}); ck(f'测试按钮：{k}', c == 200 and j.get('found'), (c, j)); print('        ', j)

    for k in ('oidc', 'oauth', 'saml'):
        print(f'[{k}] 从登录页出发，在 authentik 登录，再回到面板'); clear(); start = own(TAG + k) + '/start'
        b, trail = Browser(), []; page, news = b.signin(start, TAG + 'alice', trail); me = b.me()
        ck('普通用户：自动建账号并进入面板', page == '/' and me and me['email'] == mails['alice'] and me['role'] == 'user', (page, news, me))
        back = next((u for u in trail if '/callback?' in u or '/finish' in u), '')
        code, loc, _ = b.go(back); ck('同一个返回地址不能再用一次', loc and loc.endswith('/login') and b.news() and b.news().get('error'), (code, loc))
        x = Browser(); code, loc, _ = x.go(back); ck('别的浏览器拿到返回地址也没用', loc and loc.endswith('/login') and not x.me(), (code, loc))
        n = len(users()); b2 = Browser(); page, news = b2.signin(start, TAG + 'alice'); ck('第二次登录进同一个账号', page == '/' and b2.me()['id'] == me['id'] and len(users()) == n, (page, news))
        b = Browser(); page, news = b.signin(start, TAG + 'bob'); me = b.me(); ck('管理员组的人成为管理员', page == '/' and me and me['role'] == 'admin', (page, news, me))
        b = Browser(); page, news = b.signin(start, TAG + 'carol'); ck('不在允许的组：拒绝，也不建账号', page == '/login' and '用户组' in str(news) and not b.me() and mails['carol'] not in users(), (page, news))
        try:
            ak('POST', f'core/groups/{groups["admins"]}/remove_user/', {'pk': pk['bob']}); b = Browser(); page, news = b.signin(start, TAG + 'bob'); me = b.me()
            ck('离开管理员组后降回普通用户', page == '/' and me and me['role'] == 'user', (page, news, me))
        finally: ak('POST', f'core/groups/{groups["admins"]}/add_user/', {'pk': pk['bob']})

    if LDAP:
        for k in ('ldap', 'ldaps'):
            print(f'[{k}] 在登录页输入目录里的用户名和密码'); clear()
            say = lambda u, p, s=None: (s or session())('POST', f'/api/plus/sso/{TAG}{k}/login', {'username': u, 'password': p})
            s = session(); c, j = say(TAG + 'alice', PW, s); c2, me = s('GET', '/api/auth/me'); ck('普通用户能登录', c == 200 and c2 == 200 and me['role'] == 'user' and me['email'] == mails['alice'], (c, j, c2, me))
            s = session(); c, j = say(TAG + 'bob', PW, s); c2, me = s('GET', '/api/auth/me'); ck('管理员组的人成为管理员', c == 200 and c2 == 200 and me['role'] == 'admin', (c, j, c2, me))
            # 面板不让删别的管理员：先让他离开管理员组、登录一次降回来
            try: ak('POST', f'core/groups/{groups["admins"]}/remove_user/', {'pk': pk['bob']}); c, j = say(TAG + 'bob', PW)
            finally: ak('POST', f'core/groups/{groups["admins"]}/add_user/', {'pk': pk['bob']})
            ck('离开管理员组后降回普通用户', c == 200 and users()[mails['bob']]['role'] == 'user', (c, j))
            c, j = say(TAG + 'carol', PW); ck('不在允许的组：拒绝', c in (401, 403) and '用户组' in str(j), (c, j))
            c, j = say(TAG + 'alice', 'wrong-' + PW); ck('密码不对：拒绝', c == 401, (c, j))
            c, j = say(TAG + 'alice', ''); ck('空密码：拒绝', c in (400, 401), (c, j))
            c, j = say('*', PW); ck('用户名里的通配符不起作用', c == 401, (c, j))
finally:
    for i in made.values():
        if i: call('DELETE', f'/api/plus/sso-config/{i}')
    clear(); call('PUT', '/api/settings', {'base_url': before})
    ck('测试建的登录方式和账号都清掉了', not users() and not [p for p in call('GET', '/api/plus/sso-config')[1]['providers'] if p['slug'].startswith(TAG)])
summary()
