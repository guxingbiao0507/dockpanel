#!/usr/bin/env python3
"""异地备份测试用的三个本机服务端（只监听 127.0.0.1）：
  FTP    18921  真实的 pyftpdlib
  WebDAV 18980  PUT / MKCOL / DELETE / GET + Basic 认证，语义按 RFC 4918
  S3     18990  只接受“桶名作子域名”，按 AWS SigV4 规范校验签名，拒绝分块传输（仿阿里云 OSS 的要求）
用法：offsite_servers.py <数据目录> <密码文件>   测试账号 dptest / <密码文件内容>，S3 的 AK 为 DPTESTAK"""
import base64, hashlib, hmac, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse, parse_qsl, quote

ROOT, SECRET = sys.argv[1], open(sys.argv[2]).read().strip()
for d in ('ftp', 'dav', 's3'): os.makedirs(os.path.join(ROOT, d), exist_ok=True)

def safe(base, path):
    p = os.path.realpath(os.path.join(base, unquote(path).lstrip('/')))
    return p if p == base or p.startswith(base + os.sep) else None

class Dav(BaseHTTPRequestHandler):
    base = os.path.realpath(os.path.join(ROOT, 'dav'))
    def log_message(self, *a): pass
    def reply(self, code, body=b''):
        self.send_response(code); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def auth(self):
        want = 'Basic ' + base64.b64encode(('dptest:' + SECRET).encode()).decode()
        if self.headers.get('Authorization') == want: return True
        self.send_response(401); self.send_header('WWW-Authenticate', 'Basic realm="dav"'); self.send_header('Content-Length', '0'); self.end_headers(); return False
    def body(self):
        n = int(self.headers.get('Content-Length') or 0); return self.rfile.read(n) if n else b''
    def do_MKCOL(self):
        data = self.body()
        if not self.auth(): return
        p = safe(self.base, self.path)
        if not p: return self.reply(403)
        if os.path.exists(p): return self.reply(405)                  # 已存在
        if not os.path.isdir(os.path.dirname(p)): return self.reply(409)  # 上级不存在
        os.mkdir(p); self.reply(201)
    def do_PUT(self):
        data = self.body()
        if not self.auth(): return
        p = safe(self.base, self.path)
        if not p: return self.reply(403)
        if not os.path.isdir(os.path.dirname(p)): return self.reply(409)
        new = not os.path.exists(p); open(p, 'wb').write(data); self.reply(201 if new else 204)
    def do_GET(self):
        if not self.auth(): return
        p = safe(self.base, self.path)
        if not p or not os.path.isfile(p): return self.reply(404)
        self.reply(200, open(p, 'rb').read())
    def do_DELETE(self):
        if not self.auth(): return
        p = safe(self.base, self.path)
        if not p or not os.path.isfile(p): return self.reply(404)
        os.remove(p); self.reply(204)

def sig_key(secret, date, region, service):
    k = ('AWS4' + secret).encode()
    for part in (date, region, service, 'aws4_request'): k = hmac.new(k, part.encode(), hashlib.sha256).digest()
    return k

class S3(BaseHTTPRequestHandler):
    base = os.path.realpath(os.path.join(ROOT, 's3'))
    def log_message(self, *a): pass
    def xml(self, code, err, msg):
        b = ('<?xml version="1.0"?><Error><Code>%s</Code><Message>%s</Message></Error>' % (err, msg)).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/xml'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def ok(self, code, body=b''):
        self.send_response(code); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def check(self):
        """返回 (桶目录, 请求体)；不合格时已作答并返回 None。"""
        if 'chunked' in (self.headers.get('Transfer-Encoding') or '').lower() or 'aws-chunked' in (self.headers.get('Content-Encoding') or ''):
            self.xml(400, 'InvalidArgument', 'aws-chunked encoding is not supported'); return None
        n = int(self.headers.get('Content-Length') or 0); data = self.rfile.read(n) if n else b''
        host = (self.headers.get('Host') or '').split(':')[0]
        if not host.endswith('.s3.localhost'):
            self.xml(403, 'SecondLevelDomainForbidden', 'Please use virtual hosted style to access.'); return None
        bucket = host[:-len('.s3.localhost')]
        if bucket != 'dp-test-bucket': self.xml(404, 'NoSuchBucket', 'The specified bucket does not exist.'); return None
        a = self.headers.get('Authorization') or ''
        try:
            assert a.startswith('AWS4-HMAC-SHA256 ')
            f = dict(x.strip().split('=', 1) for x in a[len('AWS4-HMAC-SHA256 '):].split(','))
            ak, date, region, service, _ = f['Credential'].split('/')
            signed = f['SignedHeaders'].split(';')
        except Exception:
            self.xml(403, 'AccessDenied', 'missing or malformed Authorization'); return None
        payload = self.headers.get('x-amz-content-sha256')
        if payload != 'UNSIGNED-PAYLOAD': self.xml(400, 'InvalidArgument', 'x-amz-content-sha256 must be UNSIGNED-PAYLOAD'); return None
        if ak != 'DPTESTAK' or region != 'cn-test' or service != 's3' or 'host' not in signed:
            self.xml(403, 'InvalidAccessKeyId', 'unknown key, region or service'); return None
        u = urlparse(self.path)
        query = '&'.join('%s=%s' % (quote(k, safe='-_.~'), quote(v, safe='-_.~')) for k, v in sorted(parse_qsl(u.query, keep_blank_values=True)))
        heads = ''.join('%s:%s\n' % (h, ' '.join((self.headers.get(h) or '').split())) for h in signed)
        canonical = '\n'.join([self.command, u.path, query, heads, ';'.join(signed), payload])
        scope = '%s/%s/%s/aws4_request' % (date, region, service)
        to_sign = '\n'.join(['AWS4-HMAC-SHA256', self.headers.get('x-amz-date') or '', scope, hashlib.sha256(canonical.encode()).hexdigest()])
        want = hmac.new(sig_key(SECRET, date, region, service), to_sign.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want, f.get('Signature', '')):
            self.xml(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.'); return None
        return os.path.join(self.base, bucket), data
    def target(self, root):
        p = os.path.realpath(os.path.join(root, unquote(urlparse(self.path).path).lstrip('/')))
        return p if p.startswith(root + os.sep) else None
    def do_PUT(self):
        r = self.check()
        if not r: return
        p = self.target(r[0])
        if not p: return self.xml(400, 'InvalidObjectName', 'bad key')
        if '/refused-' in p: return self.xml(403, 'QuotaExceeded', 'this object is not accepted')
        os.makedirs(os.path.dirname(p), exist_ok=True); open(p, 'wb').write(r[1]); self.ok(200)
    def do_GET(self):
        r = self.check()
        if not r: return
        p = self.target(r[0])
        if not p or not os.path.isfile(p): return self.xml(404, 'NoSuchKey', 'The specified key does not exist.')
        self.ok(200, open(p, 'rb').read())
    def do_DELETE(self):
        r = self.check()
        if not r: return
        p = self.target(r[0])
        if p and os.path.isfile(p): os.remove(p)
        self.ok(204)

def ftp():
    from pyftpdlib.authorizers import DummyAuthorizer
    from pyftpdlib.handlers import FTPHandler
    from pyftpdlib.servers import FTPServer
    import logging; logging.getLogger('pyftpdlib').setLevel(logging.ERROR)
    a = DummyAuthorizer(); a.add_user('dptest', SECRET, os.path.join(ROOT, 'ftp'), perm='elradfmw')
    a.add_user('dpnodel', SECRET, os.path.join(ROOT, 'ftp'), perm='elrmw')  # 能传不能删
    FTPHandler.authorizer = a; FTPHandler.passive_ports = range(18930, 18940)
    FTPServer(('127.0.0.1', 18921), FTPHandler).serve_forever()

threading.Thread(target=ftp, daemon=True).start()
threading.Thread(target=lambda: ThreadingHTTPServer(('127.0.0.1', 18980), Dav).serve_forever(), daemon=True).start()
ThreadingHTTPServer(('127.0.0.1', 18990), S3).serve_forever()
