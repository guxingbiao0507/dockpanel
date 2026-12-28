"""测试用的登录服务（OIDC 和 OAuth 2.0），只听本机。它照测试的要求说谎：POST /set 设定下一次登录是谁、回答哪里不对。
用法：idpmock.py 端口 工作目录"""
import base64, hashlib, json, os, secrets, subprocess, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit
PORT, DIR = int(sys.argv[1]), sys.argv[2]
ME = f'http://127.0.0.1:{PORT}'
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def key(name):
    p = os.path.join(DIR, name)
    if not os.path.exists(p): subprocess.run(['openssl', 'genrsa', '-out', p, '2048'], check=True, capture_output=True)
    return p


GOOD, BAD = key('idp.pem'), key('other.pem')
MOD = bytes.fromhex(subprocess.run(['openssl', 'rsa', '-in', GOOD, '-noout', '-modulus'], check=True, capture_output=True, text=True).stdout.strip().split('=')[1])
NOW, CODES = {'user': {}, 'lie': {}}, {}


def token(claims, with_key):
    head = b64(json.dumps({'alg': 'RS256', 'kid': 'k1', 'typ': 'JWT'}).encode()) + '.' + b64(json.dumps(claims).encode())
    return head + '.' + b64(subprocess.run(['openssl', 'dgst', '-sha256', '-sign', with_key], input=head.encode(), check=True, capture_output=True).stdout)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def say(self, code, obj=None, **h):
        body = json.dumps(obj or {}).encode(); self.send_response(code)
        for k, v in {'Content-Type': 'application/json', 'Content-Length': str(len(body)), **h}.items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)

    def do_GET(self):
        u = urlsplit(self.path); q = {k: v[0] for k, v in parse_qs(u.query).items()}; lie = NOW['lie']
        if u.path == '/.well-known/openid-configuration':
            return self.say(200, {'issuer': ME, 'authorization_endpoint': ME + '/authorize', 'token_endpoint': ME + '/token', 'jwks_uri': ME + '/keys', 'userinfo_endpoint': ME + '/userinfo', 'token_endpoint_auth_methods_supported': ['client_secret_post']})
        if u.path == '/keys': return self.say(200, {'keys': [{'kty': 'RSA', 'alg': 'RS256', 'use': 'sig', 'kid': 'k1', 'n': b64(MOD), 'e': 'AQAB'}]})
        if u.path == '/authorize':
            back = {'state': lie.get('state', q.get('state', ''))}
            if lie.get('deny'): back['error'] = 'access_denied'
            else:
                back['code'] = secrets.token_urlsafe(12); CODES[back['code']] = {**q, 'user': dict(NOW['user'])}
            return self.say(302, Location=q['redirect_uri'] + '?' + urlencode(back))
        if u.path == '/userinfo':
            who = next((c['user'] for c in CODES.values() if 'Bearer ' + c.get('access', '-') == self.headers.get('Authorization')), None)
            return self.say(200, {**who, **lie.get('userinfo', {})}) if who else self.say(401)
        self.say(404)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        if self.path == '/set': NOW.update(json.loads(raw)); return self.say(200)
        if self.path != '/token': return self.say(404)
        f = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
        if f.get('client_id') != 'panel' or f.get('client_secret') != 'mock-secret': return self.say(401, {'error': 'invalid_client'})
        c = CODES.get(f.get('code'))
        pkce = b64(hashlib.sha256(f.get('code_verifier', '').encode()).digest())
        if not c or 'access' in c or c['redirect_uri'] != f.get('redirect_uri') or c.get('code_challenge') != pkce: return self.say(400, {'error': 'invalid_grant'})
        c['access'] = secrets.token_urlsafe(12); t = int(time.time()); lie = NOW['lie']
        claims = {'iss': ME, 'aud': 'panel', 'iat': t, 'exp': t + 300, 'nonce': c.get('nonce'), **c['user'], **lie.get('claims', {})}
        out = {'access_token': c['access'], 'token_type': 'Bearer'}
        if 'openid' in c.get('scope', ''): out['id_token'] = token(claims, BAD if lie.get('key') else GOOD)
        self.say(200, out)


ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
