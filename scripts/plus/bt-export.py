#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bt-export.py - 宝塔面板 (BT Panel / aaPanel) 只读盘点与迁移导出工具

在宝塔主机上以 root 运行。只读取宝塔的 SQLite 数据与配置文件，
不修改 /www 下的任何内容，不启停任何服务。

仅依赖 Python 3.6+ 标准库。输出格式见 docs/plus/bt-migration.md。
"""
from __future__ import print_function

import argparse
import atexit
import calendar
import fnmatch
import glob
import gzip
import hashlib
import io
import json
import os
import platform
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unicodedata

try:
    from urllib.parse import quote as url_quote, urlparse
except ImportError:  # pragma: no cover
    sys.stderr.write("需要 Python 3.6 或更高版本\n")
    sys.exit(2)

SCHEMA_VERSION = 1
TOOL_VERSION = "1.0.0"
DEFAULT_PANEL_ROOT = "/www/server/panel"
ENC_PREFIX = "BT-0x:"
MAX_TEXT = 4 * 1024 * 1024

DEFAULT_EXCLUDES = ["runtime/cache", "*.log", "node_modules/.cache", ".user.ini"]

# 表 -> 新版 (data/db/*.db) 中所在的库文件名
SPLIT_DB = {
    "sites": "site.db",
    "domain": "site.db",
    "binding": "site.db",
    "databases": "database.db",
    "database_servers": "database.db",
    "crontab": "crontab.db",
    "ftps": "ftp.db",
    "config": "panel.db",
    "firewall": "firewall.db",
    "firewall_new": "firewall.db",
    "docker_sites": "docker.db",
}

# 非 PHP 项目的 vhost 文件名前缀
PROJECT_PREFIX = {
    "node": "node_", "java": "java_", "go": "go_", "python": "python_",
    "other": "other_", "net": "net_", "html": "html_", "ai": "ai_",
}

SENSITIVE_KEY_RE = re.compile(r"pass|pwd|secret|token|private|credential|access_key|accesskey", re.I)
LOOPBACK = ("127.0.0.1", "localhost", "::1", "0.0.0.0", "[::1]")


class Fatal(Exception):
    pass


def log(msg):
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------

def read_bytes(path, limit=MAX_TEXT):
    try:
        with open(path, "rb") as f:
            return f.read(limit)
    except (IOError, OSError):
        return None


def read_text(path, limit=MAX_TEXT):
    data = read_bytes(path, limit)
    if data is None:
        return None
    return data.decode("utf-8", "replace")


def read_json(path):
    txt = read_text(path)
    if txt is None:
        return None
    try:
        return json.loads(txt)
    except ValueError:
        return None


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def to_int(v, default=None):
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return default


def size_value(v):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return 0


def safe_name(name):
    s = re.sub(r"[^A-Za-z0-9._-]", "_", str(name))
    s = s.strip(".") or "_"
    return s[:200]


def run_cmd(args, timeout=30, env=None):
    """运行只读的外部命令, 返回 (returncode, stdout, stderr); 任何异常返回 (None, '', 原因)"""
    try:
        p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             stdin=subprocess.PIPE, env=env)
        try:
            out, err = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()
            return None, "", "timeout"
        return p.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")
    except (OSError, ValueError) as e:
        return None, "", str(e)


def which(name, extra_dirs=()):
    for d in extra_dirs:
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return shutil.which(name)


def strip_comments(conf):
    """去掉 nginx/apache 配置中的整行注释与行尾注释 (保守处理)"""
    out = []
    for line in conf.splitlines():
        s = line.strip()
        if s.startswith("#"):
            continue
        out.append(line)
    return "\n".join(out)


def disp_width(s):
    w = 0
    for ch in s:
        w += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return w


def pad(s, width):
    s = str(s)
    return s + " " * max(0, width - disp_width(s))


def clip(s, width):
    s = str(s)
    if disp_width(s) <= width:
        return s
    out = ""
    for ch in s:
        if disp_width(out + ch) > width - 2:
            break
        out += ch
    return out + ".."


# --------------------------------------------------------------------------
# SQLite 只读访问
# --------------------------------------------------------------------------

class PanelDB(object):
    """按表名定位宝塔的 SQLite 文件, 兼容新版分库与旧版单库 default.db"""

    def __init__(self, panel_root, warnings):
        self.panel_root = panel_root
        self.warnings = warnings
        self.data_dir = os.path.join(panel_root, "data")
        self.split_dir = os.path.join(self.data_dir, "db")
        self._conns = {}
        self._tables = {}
        self._tmpdir = None
        self.used = {}
        self.layout = "split" if glob.glob(os.path.join(self.split_dir, "*.db")) else "single"

    def _open(self, path):
        if path in self._conns:
            return self._conns[path]
        conn = None
        if os.path.isfile(path) and os.path.getsize(path) > 0:
            modes = [("?mode=ro", "ro"), ("?mode=ro&immutable=1", "immutable")]
            target = os.path.abspath(path)
            if self._is_wal(path):
                # WAL 模式下普通只读连接仍可能创建/改写 -shm 文件, 为保证不碰 /www:
                # 没有待合并的 WAL 时用 immutable; 否则把库和 WAL 复制到私有临时目录再读
                wal = path + "-wal"
                if os.path.isfile(wal) and os.path.getsize(wal) > 0:
                    copied = self._private_copy(path)
                    if copied:
                        target = copied
                        modes = [("?mode=rwc", "copy")]
                    else:
                        modes = [("?mode=ro&immutable=1", "immutable")]
                else:
                    modes = [("?mode=ro&immutable=1", "immutable-clean")]
            quoted = url_quote(target)
            for suffix, label in modes:
                try:
                    c = sqlite3.connect("file:" + quoted + suffix, uri=True, timeout=5)
                    c.execute("SELECT count(*) FROM sqlite_master").fetchone()
                    conn = c
                    if label == "immutable":
                        note = "数据库 %s 以 immutable 方式打开" % os.path.basename(path)
                        if os.path.exists(path + "-wal"):
                            note += " (存在 WAL 文件, 最近尚未落盘的改动可能读不到)"
                        self.warnings.append(note)
                    break
                except sqlite3.Error:
                    continue
            if conn is None:
                self.warnings.append("无法只读打开数据库文件: %s" % os.path.basename(path))
        self._conns[path] = conn
        return conn

    @staticmethod
    def _is_wal(path):
        """SQLite 文件头第 18/19 字节为 2 表示 WAL 日志模式"""
        try:
            with open(path, "rb") as f:
                head = f.read(20)
            return len(head) >= 20 and (head[18] == 2 or head[19] == 2)
        except (IOError, OSError):
            return False

    def _private_copy(self, path):
        try:
            if self._tmpdir is None:
                self._tmpdir = tempfile.mkdtemp(prefix="btx-db-")
                os.chmod(self._tmpdir, 0o700)
            sub = tempfile.mkdtemp(dir=self._tmpdir)
            dst = os.path.join(sub, os.path.basename(path))
            shutil.copyfile(path, dst)
            shutil.copyfile(path + "-wal", dst + "-wal")
            return dst
        except (IOError, OSError):
            return None

    def _has_table(self, path, table):
        key = (path, table)
        if key not in self._tables:
            conn = self._open(path)
            ok = False
            if conn is not None:
                try:
                    ok = conn.execute(
                        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?",
                        (table,)).fetchone()[0] > 0
                except sqlite3.Error:
                    ok = False
            self._tables[key] = ok
        return self._tables[key]

    def candidates(self, table):
        c = []
        if table in SPLIT_DB:
            c.append(os.path.join(self.split_dir, SPLIT_DB[table]))
        c.append(os.path.join(self.split_dir, "default.db"))
        c.append(os.path.join(self.data_dir, "default.db"))
        return c

    def _count(self, path, table):
        try:
            return self._open(path).execute('SELECT count(*) FROM "%s"' % table).fetchone()[0]
        except (sqlite3.Error, AttributeError):
            return 0

    def locate(self, table):
        found = [p for p in self.candidates(table) if self._has_table(p, table)]
        if not found:
            return None
        chosen = found[0]
        n = self._count(chosen, table)
        if n == 0:
            for other in found[1:]:
                m = self._count(other, table)
                if m > 0:
                    self.warnings.append(
                        "表 %s 在 %s 中为空, 但旧库 %s 中有 %d 行, 已按当前库处理 (旧库数据可能是升级残留)"
                        % (table, os.path.relpath(chosen, self.data_dir),
                           os.path.relpath(other, self.data_dir), m))
                    break
        return chosen

    def rows(self, table, order="id"):
        """返回 list[dict]; 表不存在返回 None"""
        path = self.locate(table)
        if path is None:
            return None
        conn = self._open(path)
        self.used[table] = os.path.relpath(path, self.data_dir)
        try:
            cols = [r[1] for r in conn.execute('PRAGMA table_info("%s")' % table).fetchall()]
            sql = 'SELECT * FROM "%s"' % table
            if order in cols:
                sql += ' ORDER BY "%s"' % order
            cur = conn.execute(sql)
            names = [d[0] for d in cur.description]
            out = []
            for r in cur.fetchall():
                out.append(dict(zip(names, r)))
            return out
        except sqlite3.Error as e:
            self.warnings.append("读取表 %s 失败: %s" % (table, e))
            return None

    def close(self):
        for c in self._conns.values():
            if c is not None:
                try:
                    c.close()
                except sqlite3.Error:
                    pass
        self._conns = {}
        if self._tmpdir:
            shutil.rmtree(self._tmpdir, ignore_errors=True)
            self._tmpdir = None


# --------------------------------------------------------------------------
# 宝塔字段解密 (新版面板把 password 等字段加密存为 "BT-0x:..." )
# --------------------------------------------------------------------------

_DECRYPT_HELPER = r"""
import sys, os, json
root = sys.argv[1]
vals = json.loads(sys.stdin.read())
out = [None] * len(vals)
# div.pl 不存在时宝塔的解密函数会去创建它; 为保证只读, 这种情况直接放弃
if os.path.exists(os.path.join(root, 'data', 'div.pl')):
    os.chdir(root)
    sys.path.insert(0, 'class/')
    try:
        import PluginLoader
        for i, v in enumerate(vals):
            try:
                r = PluginLoader.db_decrypt(v)
                m = r.get('msg') if isinstance(r, dict) else None
                if isinstance(m, str) and m and m != v:
                    out[i] = m
            except Exception:
                pass
    except Exception:
        pass
sys.stdout.write('\n@@BTX@@' + json.dumps(out))
"""


class Decryptor(object):
    def __init__(self, panel_root, warnings):
        self.panel_root = panel_root
        self.warnings = warnings
        self.cache = {}
        self._warned = False

    def _python(self):
        for p in (os.path.join(self.panel_root, "pyenv/bin/python3"),
                  os.path.join(self.panel_root, "pyenv/bin/python")):
            if os.path.exists(p):
                return p
        return None

    def decrypt_many(self, values):
        """values: 可能带 BT-0x: 前缀的字符串列表. 返回同长度列表, 解不开的为 None"""
        todo = []
        for v in values:
            if isinstance(v, str) and v.startswith(ENC_PREFIX) and v not in self.cache:
                todo.append(v)
        todo = list(dict.fromkeys(todo))
        if todo:
            py = self._python()
            result = [None] * len(todo)
            if py and glob.glob(os.path.join(self.panel_root, "class/PluginLoader*")):
                try:
                    p = subprocess.Popen([py, "-c", _DECRYPT_HELPER, self.panel_root],
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, cwd="/")
                    payload = json.dumps([v[len(ENC_PREFIX):] for v in todo]).encode("utf-8")
                    out, _ = p.communicate(payload, timeout=60)
                    txt = out.decode("utf-8", "replace")
                    if "@@BTX@@" in txt:
                        parsed = json.loads(txt.split("@@BTX@@")[-1])
                        if isinstance(parsed, list) and len(parsed) == len(todo):
                            result = parsed
                except (OSError, ValueError, subprocess.TimeoutExpired):
                    pass
            for v, r in zip(todo, result):
                self.cache[v] = r
            if any(r is None for r in result) and not self._warned:
                self._warned = True
                self.warnings.append(
                    "部分密码字段为宝塔加密格式 (BT-0x:) 且无法解密, 对应密码将为空, 迁移后需重设")
        out = []
        for v in values:
            if isinstance(v, str) and v.startswith(ENC_PREFIX):
                out.append(self.cache.get(v))
            else:
                out.append(v)
        return out

    def one(self, value):
        return self.decrypt_many([value])[0]


# --------------------------------------------------------------------------
# nginx / apache 配置解析
# --------------------------------------------------------------------------

def nginx_locations(conf):
    """提取 location 块: [(modifier+path, body)]"""
    out = []
    text = strip_comments(conf)
    for m in re.finditer(r"(?m)^[ \t]*location\s+([^{;]+?)\s*\{", text):
        start = m.end()
        depth = 1
        i = start
        n = len(text)
        while i < n and depth > 0:
            ch = text[i]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            i += 1
        out.append((m.group(1).strip(), text[start:i - 1]))
    return out


def defines_root_location(conf):
    for path, _ in nginx_locations(conf):
        if re.sub(r"\s+", " ", path) in ("/", "= /", "^~ /"):
            return True
    return False


def target_is_remote(target):
    if not target:
        return False
    t = target.strip()
    if t.startswith("unix:") or t.startswith("http://unix:"):
        return False
    if "://" not in t:
        t = "http://" + t
    try:
        host = urlparse(t).hostname or ""
    except ValueError:
        return False
    if not host or host in LOOPBACK or host.startswith("127."):
        return False
    if host.startswith("$"):
        return False
    # 不含点和冒号的名字通常是本机 upstream 名称, 无法判定为远程
    return "." in host or ":" in host


def parse_proxy_body(path, body):
    m = re.search(r"proxy_pass\s+([^;]+);", body)
    if not m:
        return None
    host = re.search(r"proxy_set_header\s+Host\s+([^;]+);", body, re.I)
    subs = []
    for s in re.finditer(r"""sub_filter\s+("[^"]*"|'[^']*'|\S+)\s+("[^"]*"|'[^']*'|[^;\s]+)\s*;""", body):
        subs.append({"from": s.group(1).strip("\"'"), "to": s.group(2).strip("\"'")})
    cache = bool(re.search(r"proxy_cache\s+(?!off)[^;]+;", body))
    return {
        "path": path,
        "target": m.group(1).strip(),
        "host_header": host.group(1).strip() if host else None,
        "websocket": bool(re.search(r"proxy_set_header\s+Upgrade", body, re.I)),
        "cache": cache,
        "sub_filters": subs,
    }


def parse_cert(path):
    """解析 PEM 证书 (第一张). 失败返回 None"""
    info = None
    try:
        import ssl
        d = ssl._ssl._test_decode_cert(path)

        def pick(seq, keys):
            flat = {}
            for rdn in seq or ():
                for k, v in rdn:
                    flat.setdefault(k, v)
            for k in keys:
                if k in flat:
                    return flat[k]
            return None

        not_after = None
        days = None
        if d.get("notAfter"):
            ts = ssl.cert_time_to_seconds(d["notAfter"])
            not_after = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))
            days = int((ts - time.time()) // 86400)
        info = {
            "issuer": pick(d.get("issuer"), ("organizationName", "commonName")),
            "subject": pick(d.get("subject"), ("commonName",)),
            "san": [v for k, v in d.get("subjectAltName", ()) if k == "DNS"],
            "not_after": not_after,
            "days_left": days,
        }
    except Exception:
        info = None
    if info is None and shutil.which("openssl"):
        rc, out, _ = run_cmd(["openssl", "x509", "-in", path, "-noout", "-text"], timeout=15)
        if rc == 0:
            subj = re.search(r"Subject:.*?CN\s*=\s*([^,\n/]+)", out)
            iss = re.search(r"Issuer:.*?O\s*=\s*([^,\n/]+)", out) or re.search(r"Issuer:.*?CN\s*=\s*([^,\n/]+)", out)
            end = re.search(r"Not After\s*:\s*(.+)", out)
            not_after = None
            days = None
            if end:
                try:
                    ts = calendar.timegm(time.strptime(end.group(1).strip(), "%b %d %H:%M:%S %Y %Z"))
                    not_after = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))
                    days = int((ts - time.time()) // 86400)
                except ValueError:
                    pass
            info = {
                "issuer": iss.group(1).strip() if iss else None,
                "subject": subj.group(1).strip() if subj else None,
                "san": re.findall(r"DNS:([^,\s]+)", out),
                "not_after": not_after,
                "days_left": days,
            }
    return info


# --------------------------------------------------------------------------
# 采集器
# --------------------------------------------------------------------------

class Collector(object):
    def __init__(self, args):
        self.args = args
        self.panel_root = os.path.abspath(args.panel_root)
        self.server_root = os.path.dirname(self.panel_root)
        self.warnings = []
        if not os.path.isdir(os.path.join(self.panel_root, "data")):
            raise Fatal("未找到宝塔面板数据目录: %s/data (可用 --panel-root 指定面板目录)" % self.panel_root)
        self.db = PanelDB(self.panel_root, self.warnings)
        if self.db.locate("sites") is None:
            raise Fatal("在 %s/data 下未找到包含 sites 表的宝塔数据库" % self.panel_root)
        self.dec = Decryptor(self.panel_root, self.warnings)
        self.with_secrets = bool(getattr(args, "with_secrets", False))
        self.webserver = None
        self._config_row = None
        self._mysql_root_ok = None
        self._mysql_cnf_cache = {}

    def warn(self, msg):
        if msg not in self.warnings:
            self.warnings.append(msg)

    # ---------------- host ----------------

    def config_row(self):
        if self._config_row is None:
            rows = self.db.rows("config") or []
            self._config_row = rows[0] if rows else {}
        return self._config_row

    def detect_webserver(self):
        sr = self.server_root
        ws = None
        if os.path.exists(os.path.join(sr, "nginx/sbin/nginx")):
            ws = "nginx"
        elif os.path.exists(os.path.join(sr, "apache/bin/apachectl")):
            ws = "apache"
        elif os.path.exists("/usr/local/lsws/bin/lswsctrl") and self.panel_root == DEFAULT_PANEL_ROOT:
            ws = "openlitespeed"
        if ws is None:
            cfg = str(self.config_row().get("webserver") or "").lower()
            if cfg in ("nginx", "apache", "openlitespeed"):
                ws = cfg
        if ws is None:
            for cand in ("nginx", "apache", "openlitespeed"):
                confs = [f for f in glob.glob(os.path.join(self.panel_root, "vhost", cand, "*.conf"))
                         if not os.path.basename(f).startswith("0.")]
                if confs:
                    ws = cand
                    break
        if ws is None:
            ws = "nginx"
            self.warn("无法确定 Web 服务器类型, 按 nginx 处理")
        self.webserver = ws
        return ws

    def host_info(self):
        sr = self.server_root
        os_name = None
        txt = read_text("/etc/os-release") or ""
        m = re.search(r'(?m)^PRETTY_NAME="?([^"\n]+)"?', txt)
        if m:
            os_name = m.group(1)
        elif os.path.exists("/etc/redhat-release"):
            os_name = (read_text("/etc/redhat-release") or "").strip()

        panel_version = None
        common = read_text(os.path.join(self.panel_root, "class/common.py")) or ""
        m = re.search(r"""g\.version\s*=\s*['"]([^'"]+)['"]""", common)
        if m:
            panel_version = m.group(1)
        else:
            self.warn("未能识别面板版本 (class/common.py)")

        ws = self.detect_webserver()
        ws_version = None
        vfile = {"nginx": "nginx/version.pl", "apache": "apache/version.pl"}.get(ws)
        if vfile:
            ws_version = (read_text(os.path.join(sr, vfile)) or "").strip() or None

        php_versions = []
        for d in sorted(glob.glob(os.path.join(sr, "php", "*"))):
            b = os.path.basename(d)
            if re.match(r"^\d{2,3}$", b) and os.path.isdir(d):
                full = (read_text(os.path.join(d, "version.pl")) or "").strip() or None
                php_versions.append({"id": b, "version": full,
                                     "installed": os.path.exists(os.path.join(d, "bin/php"))})

        mysql_version = (read_text(os.path.join(sr, "mysql/version.pl")) or "").strip() or None
        return {
            "os": os_name,
            "kernel": platform.release(),
            "arch": platform.machine(),
            "panel_version": panel_version,
            "panel_root": self.panel_root,
            "db_layout": self.db.layout,
            "webserver": ws,
            "webserver_version": ws_version,
            "php_versions": php_versions,
            "mysql_version": mysql_version,
            "python": platform.python_version(),
        }

    # ---------------- sites ----------------

    def vhost_dir(self):
        return os.path.join(self.panel_root, "vhost", self.webserver)

    def find_vhost(self, name, project_type):
        base = self.vhost_dir()
        pt = (project_type or "").lower()
        cands = []
        prefix = PROJECT_PREFIX.get(pt)
        if prefix:
            cands.append(os.path.join(base, prefix + name + ".conf"))
        cands.append(os.path.join(base, name + ".conf"))
        for p in PROJECT_PREFIX.values():
            cands.append(os.path.join(base, p + name + ".conf"))
        for c in cands:
            if os.path.isfile(c):
                return c
        return None

    def site_ssl(self, name, conf):
        cert_dir = os.path.join(self.panel_root, "vhost/cert", name)
        cert = os.path.join(cert_dir, "fullchain.pem")
        key = os.path.join(cert_dir, "privkey.pem")
        enabled = False
        if conf:
            c = strip_comments(conf)
            m = re.search(r"ssl_certificate\s+([^;\s]+)\s*;", c) or \
                re.search(r"SSLCertificateFile\s+(\S+)", c) or \
                re.search(r"certFile\s+(\S+)", c)
            if m:
                enabled = True
                p = m.group(1).strip("\"'")
                if os.path.isfile(p):
                    cert = p
                mk = re.search(r"ssl_certificate_key\s+([^;\s]+)\s*;", c) or \
                    re.search(r"SSLCertificateKeyFile\s+(\S+)", c) or \
                    re.search(r"keyFile\s+(\S+)", c)
                if mk and os.path.isfile(mk.group(1).strip("\"'")):
                    key = mk.group(1).strip("\"'")
        out = {
            "enabled": enabled,
            "force_https": bool(conf and "HTTP_TO_HTTPS_START" in conf),
            "cert_present": os.path.isfile(cert),
            "issuer": None, "subject": None, "san": [], "not_after": None, "days_left": None,
        }
        if os.path.isfile(cert):
            info = parse_cert(cert)
            if info:
                out.update(info)
            elif enabled:
                self.warn("站点 %s 的证书无法解析" % name)
        return out, (cert if os.path.isfile(cert) else None), (key if os.path.isfile(key) else None)

    def site_rewrite(self, name, vhost_path, root):
        res = {"present": False, "bytes": 0, "defines_root_location": False, "sha256": None}
        path = None
        if self.webserver == "nginx":
            cands = [os.path.join(self.panel_root, "vhost/rewrite", name + ".conf")]
            if vhost_path:
                cands.append(os.path.join(self.panel_root, "vhost/rewrite", os.path.basename(vhost_path)))
            for c in cands:
                if os.path.isfile(c):
                    path = c
                    break
        elif self.webserver == "apache" and root:
            c = os.path.join(root, ".htaccess")
            if os.path.isfile(c):
                path = c
        if path:
            data = read_bytes(path) or b""
            text = data.decode("utf-8", "replace")
            if strip_comments(text).strip():
                res["present"] = True
                res["bytes"] = len(data)
                res["sha256"] = hashlib.sha256(data).hexdigest()
                if self.webserver == "nginx":
                    res["defines_root_location"] = defines_root_location(text)
        return res, path

    def site_proxies(self, name, conf, proxyfile):
        ws = self.webserver
        proxies = []
        files = []
        pdir = os.path.join(self.panel_root, "vhost", ws, "proxy", name)
        seen_files = set()
        for ent in proxyfile:
            if not isinstance(ent, dict) or ent.get("sitename") != name:
                continue
            pname = str(ent.get("proxyname") or "")
            md5 = hashlib.md5(pname.encode("utf-8")).hexdigest()
            fpath = os.path.join(pdir, "%s_%s.conf" % (md5, name))
            body = read_text(fpath) if os.path.isfile(fpath) else None
            subs = []
            raw = ent.get("subfilter")
            if isinstance(raw, str):
                try:
                    raw = json.loads(raw)
                except ValueError:
                    raw = []
            for s in raw or []:
                if isinstance(s, dict) and (s.get("sub1") or s.get("sub2")):
                    subs.append({"from": s.get("sub1") or "", "to": s.get("sub2") or ""})
            item = {
                "name": pname,
                "path": ent.get("proxydir") or "/",
                "target": ent.get("proxysite"),
                "host_header": ent.get("todomain") or None,
                "websocket": bool(body and re.search(r"proxy_set_header\s+Upgrade", body, re.I)),
                "cache": to_int(ent.get("cache"), 0) == 1,
                "cache_time": ent.get("cachetime"),
                "sub_filters": subs,
                "advanced": to_int(ent.get("advanced"), 0) == 1,
                "enabled": to_int(ent.get("type"), 1) == 1,
                "source": "panel",
                "file": None,
            }
            if body is not None:
                seen_files.add(fpath)
                item["file"] = os.path.basename(fpath)
                files.append(fpath)
            proxies.append(item)
        for fpath in sorted(glob.glob(os.path.join(pdir, "*.conf"))):
            if fpath in seen_files:
                continue
            files.append(fpath)
            body = read_text(fpath) or ""
            found = False
            if ws == "nginx":
                for lpath, lbody in nginx_locations(body):
                    p = parse_proxy_body(lpath, lbody)
                    if p:
                        found = True
                        p.update({"name": os.path.basename(fpath)[:-5], "enabled": True,
                                  "source": "file", "file": os.path.basename(fpath),
                                  "advanced": False, "cache_time": None})
                        proxies.append(p)
            else:
                for m in re.finditer(r"(?m)^\s*ProxyPass\s+(\S+)\s+(\S+)", strip_comments(body)):
                    found = True
                    proxies.append({"name": os.path.basename(fpath)[:-5], "path": m.group(1),
                                    "target": m.group(2), "host_header": None, "websocket": False,
                                    "cache": False, "cache_time": None, "sub_filters": [],
                                    "advanced": False, "enabled": True, "source": "file",
                                    "file": os.path.basename(fpath)})
            if not found:
                self.warn("站点 %s 的反代配置文件 %s 未能解析出 proxy_pass" % (name, os.path.basename(fpath)))
        # vhost 内联的反向代理 (Node/Java/Go/Python/反代项目, 以及旧版面板的内联反代)
        if conf and ws == "nginx":
            for lpath, lbody in nginx_locations(conf):
                p = parse_proxy_body(lpath, lbody)
                if p:
                    p.update({"name": "vhost:" + lpath, "enabled": True, "source": "vhost",
                              "file": None, "advanced": False, "cache_time": None})
                    proxies.append(p)
        elif conf and ws == "apache":
            for m in re.finditer(r"(?m)^\s*ProxyPass\s+(\S+)\s+(\S+)", strip_comments(conf)):
                proxies.append({"name": "vhost:" + m.group(1), "path": m.group(1), "target": m.group(2),
                                "host_header": None, "websocket": False, "cache": False,
                                "cache_time": None, "sub_filters": [], "advanced": False,
                                "enabled": True, "source": "vhost", "file": None})
        return proxies, files

    def site_redirects(self, name, redirect_conf):
        out = []
        for ent in redirect_conf:
            if not isinstance(ent, dict) or ent.get("sitename") != name:
                continue
            kind = ent.get("domainorpath") or "domain"
            out.append({
                "name": ent.get("redirectname"),
                "kind": kind,
                "domains": ent.get("redirectdomain") if isinstance(ent.get("redirectdomain"), list) else [],
                "path": ent.get("redirectpath") or None,
                "target": ent.get("tourl"),
                "code": to_int(ent.get("redirecttype"), 301),
                "keep_path": to_int(ent.get("holdpath"), 0) == 1,
                "enabled": to_int(ent.get("type"), 1) == 1,
            })
        rdir = os.path.join(self.panel_root, "vhost", self.webserver, "redirect", name)
        files = sorted(glob.glob(os.path.join(rdir, "*.conf")))
        return out, files

    def site_hotlink(self, conf):
        if not conf or "SECURITY-START" not in conf:
            return {"enabled": False, "extensions": [], "domains": [], "allow_empty_referer": False}
        m = re.search(r"#SECURITY-START(.|\n)+?#SECURITY-END", conf)
        blk = m.group(0) if m else ""
        ext = re.search(r"\\\.\(([^)]+)\)\$", blk)
        dom = re.search(r"valid_referers\s+([^;]+);", blk)
        tokens = dom.group(1).split() if dom else []
        return {
            "enabled": True,
            "extensions": ext.group(1).split("|") if ext else [],
            "domains": [t for t in tokens if t not in ("none", "blocked")],
            "allow_empty_referer": "none" in tokens,
        }

    def collect_sites(self):
        rows = self.db.rows("sites")
        if rows is None:
            raise Fatal("读取 sites 表失败")
        domains = self.db.rows("domain") or []
        bindings = self.db.rows("binding") or []
        proxyfile = read_json(os.path.join(self.panel_root, "data/proxyfile.json"))
        if not isinstance(proxyfile, list):
            proxyfile = []
        redirect_conf = read_json(os.path.join(self.panel_root, "data/redirect.conf"))
        if not isinstance(redirect_conf, list):
            redirect_conf = []
        dir_auth_conf = read_json(os.path.join(self.panel_root, "data/site_dir_auth.json"))
        if not isinstance(dir_auth_conf, dict):
            dir_auth_conf = {}

        sites = []
        self._site_files = {}
        for r in rows:
            try:
                sites.append(self._one_site(r, domains, bindings, proxyfile, redirect_conf, dir_auth_conf))
            except Exception as e:  # 单个站点失败不影响整体
                self.warn("站点 id=%s 采集失败: %s" % (r.get("id"), e))
        return sites

    def _one_site(self, r, domains, bindings, proxyfile, redirect_conf, dir_auth_conf):
        ws = self.webserver
        name = str(r.get("name") or "")
        path = str(r.get("path") or "")
        ptype = r.get("project_type") or "PHP"
        notes = []
        vhost_path = self.find_vhost(name, ptype)
        conf = read_text(vhost_path) if vhost_path else None
        if conf is None:
            notes.append("未找到该站点的 %s 虚拟主机配置文件, 只能按数据库记录迁移" % ws)
        cclean = strip_comments(conf) if conf else ""

        # 运行目录
        root = path
        if conf:
            if ws == "nginx":
                m = re.search(r"(?m)^\s*root\s+([^;]+);", cclean)
            elif ws == "apache":
                m = re.search(r'DocumentRoot\s+"?([^"\n]+)"?', cclean)
            else:
                m = re.search(r"vhRoot\s+(\S+)", cclean)
            if m:
                root = m.group(1).strip().strip("\"'")
        run_path = "/"
        if root != path and path and root.startswith(path.rstrip("/") + "/"):
            run_path = "/" + root[len(path.rstrip("/")) + 1:].strip("/")
        elif root != path and conf:
            notes.append("vhost 中的根目录与面板记录的站点目录不一致, 请人工核对")

        # PHP 版本
        php_version = None
        if str(ptype).upper() == "PHP":
            if conf and ws == "nginx":
                m = re.search(r"include\s+enable-php-([0-9A-Za-z]+)[^;]*\.conf\s*;", cclean)
                php_version = m.group(1) if m else "00"
            elif conf and ws == "apache":
                m = re.search(r"php-cgi-([0-9A-Za-z]+)\.sock", cclean)
                php_version = m.group(1) if m else "00"
            elif conf:
                detail = read_text(os.path.join(self.vhost_dir(), "detail", name + ".conf")) or ""
                m = re.search(r"lsphp(\d+)", detail + conf)
                php_version = m.group(1) if m else "00"

        doms = []
        for d in domains:
            if d.get("pid") == r.get("id"):
                doms.append({"name": d.get("name"), "port": to_int(d.get("port"), 80)})
        binds = []
        for b in bindings:
            if b.get("pid") == r.get("id"):
                binds.append({"domain": b.get("domain"), "path": b.get("path"),
                              "port": to_int(b.get("port"), 80)})

        ssl_info, cert_file, key_file = self.site_ssl(name, conf)
        rewrite, rewrite_file = self.site_rewrite(name, vhost_path, root)
        proxies, proxy_files = self.site_proxies(name, conf, proxyfile)
        redirects, redirect_files = self.site_redirects(name, redirect_conf)

        dir_auth = []
        auth_files = []
        for a in dir_auth_conf.get(name) or []:
            if isinstance(a, dict):
                dir_auth.append({"name": a.get("name"), "path": a.get("site_dir")})
                if a.get("auth_file") and os.path.isfile(str(a.get("auth_file"))):
                    auth_files.append((safe_name(a.get("name") or "auth"), str(a.get("auth_file"))))

        hotlink = self.site_hotlink(conf)

        default_documents = []
        if conf:
            if ws == "nginx":
                m = re.search(r"(?m)^\s*index\s+([^;]+);", cclean)
            else:
                m = re.search(r"(?m)^\s*DirectoryIndex\s+(.+)$", cclean)
            if m:
                default_documents = m.group(1).split()
        if not default_documents and r.get("index"):
            default_documents = [x for x in re.split(r"[,\s]+", str(r.get("index"))) if x]

        open_basedir = None
        user_ini = None
        for cand in (os.path.join(root, ".user.ini"), os.path.join(path, ".user.ini")):
            if os.path.isfile(cand):
                txt = read_text(cand, 65536) or ""
                user_ini = cand
                m = re.search(r"(?m)^\s*open_basedir\s*=\s*(.+)$", txt)
                if m:
                    open_basedir = m.group(1).strip()
                break

        logs = {"access": None, "error": None}
        if conf:
            if ws == "nginx":
                for key, direct in (("access", "access_log"), ("error", "error_log")):
                    for m in re.finditer(r"(?m)^\s*%s\s+(\S+?)[\s;]" % direct, cclean):
                        v = m.group(1)
                        if v.startswith("/") and v != "/dev/null":
                            logs[key] = v
                            break
            elif ws == "apache":
                m = re.search(r'CustomLog\s+"?([^"\s]+)', cclean)
                logs["access"] = m.group(1) if m else None
                m = re.search(r'ErrorLog\s+"?([^"\s]+)', cclean)
                logs["error"] = m.group(1) if m else None

        size_bytes = None
        if getattr(self.args, "sizes", False) and os.path.isdir(path):
            rc, out, _ = run_cmd(["du", "-sb", path], timeout=1800)
            if rc is not None and out.strip():
                size_bytes = to_int(out.split()[0])
            if size_bytes is None:
                self.warn("站点 %s 的目录大小统计失败" % name)

        project_config = None
        raw_pc = r.get("project_config")
        if raw_pc:
            try:
                project_config = json.loads(raw_pc) if isinstance(raw_pc, str) else raw_pc
            except ValueError:
                project_config = None
            if isinstance(project_config, dict) and not self.with_secrets:
                project_config = redact(project_config)
            if project_config == {}:
                project_config = None

        # ---------- 兼容性判断 ----------
        legacy_php = False
        if php_version and php_version.isdigit() and php_version != "00":
            legacy_php = int(php_version) < 81
            if legacy_php:
                notes.append("使用旧版 PHP %s.%s (低于 8.1), 目标面板需安装对应旧版本或升级应用"
                             % (php_version[:-1], php_version[-1]))
        elif php_version and not php_version.isdigit():
            notes.append("PHP 版本为自定义 (%s), 需人工确认 PHP 处理方式" % php_version)
        apache_htaccess = False
        if ws == "apache":
            ht = os.path.join(root, ".htaccess")
            apache_htaccess = os.path.isfile(ht) and os.path.getsize(ht) > 0
            if apache_htaccess:
                notes.append("Apache 站点使用 .htaccess 规则, 迁移到 nginx 需人工改写为伪静态规则")
        elif ws == "openlitespeed":
            notes.append("OpenLiteSpeed 站点配置无法自动转换, 需人工迁移重写规则")
        if rewrite["present"] and rewrite["defines_root_location"]:
            notes.append("伪静态规则自带 location / 块, 导入时不能再生成默认的 location /, 否则 nginx 报重复")
        remote_proxy = any(target_is_remote(p.get("target")) for p in proxies)
        if remote_proxy:
            notes.append("存在指向非本机地址的反向代理, 迁移后需确认新主机到目标地址的网络连通与白名单")
        if any(p.get("advanced") or p.get("cache") or p.get("sub_filters") for p in proxies):
            notes.append("反向代理使用了缓存/内容替换/高级配置, 需对照 proxy/*.conf 人工核对")
        if any(p.get("source") == "vhost" and not target_is_remote(p.get("target")) for p in proxies):
            notes.append("vhost 中存在转发到本机端口的反向代理, 后端进程 (Node/Java/Go/Python 等) 不会随站点自动迁移")
        if str(ptype).upper() not in ("PHP", "HTML", "PROXY"):
            notes.append("项目类型为 %s, 运行环境与进程守护需在目标主机重新部署" % ptype)
        if dir_auth:
            notes.append("启用了目录密码保护 (%d 处), 密码文件不随默认导出, 需重新设置" % len(dir_auth))
        if hotlink["enabled"]:
            notes.append("启用了防盗链, 需在目标面板重新配置")
        if redirects or redirect_files:
            notes.append("存在重定向规则 (%d 条), 请对照 redirect/*.conf 核对" % max(len(redirects), len(redirect_files)))
        if binds:
            notes.append("存在子目录绑定 (%d 条), 目标面板需按独立站点或 location 处理" % len(binds))
        if run_path != "/":
            notes.append("运行目录为 %s, 导入时站点根目录需指向该子目录" % run_path)
        if any(d["port"] not in (80, 443) for d in doms):
            notes.append("存在非 80/443 端口的域名绑定, 需在目标主机放行端口")
        if ssl_info["enabled"] and ssl_info["days_left"] is not None:
            if ssl_info["days_left"] < 0:
                notes.append("SSL 证书已过期, 迁移后需重新签发")
            elif ssl_info["days_left"] < 30:
                notes.append("SSL 证书将在 %d 天内到期, 建议迁移后立即重新签发" % ssl_info["days_left"])
        if ssl_info["enabled"] and not ssl_info["cert_present"]:
            notes.append("vhost 启用了 SSL 但未找到证书文件")
        if str(r.get("status")) not in ("1", "True", "true"):
            notes.append("站点在宝塔中为停用状态")
        if path and not os.path.isdir(path):
            notes.append("站点目录不存在: 文件无法导出")
        edate = str(r.get("edate") or "")
        if edate and not edate.startswith("0000"):
            notes.append("站点设置了到期时间 %s" % edate)

        site = {
            "id": r.get("id"),
            "name": name,
            "path": path,
            "run_path": run_path,
            "status": "running" if str(r.get("status")) in ("1", "True", "true") else "stopped",
            "project_type": ptype,
            "php_version": php_version,
            "remark": r.get("ps"),
            "created_at": r.get("addtime"),
            "expires": edate if edate and not edate.startswith("0000") else None,
            "domains": doms,
            "bindings": binds,
            "ssl": ssl_info,
            "rewrite": rewrite,
            "proxies": proxies,
            "redirects": redirects,
            "dir_auth": dir_auth,
            "hotlink": hotlink,
            "default_documents": default_documents,
            "open_basedir": open_basedir,
            "size_bytes": size_bytes,
            "logs": logs,
            "project_config": project_config,
            "compat": {
                "legacy_php": legacy_php,
                "needs_rewrite": bool(rewrite["present"] or apache_htaccess),
                "remote_proxy": remote_proxy,
                "apache_htaccess": apache_htaccess,
                "notes": notes,
            },
            "bundle": None,
        }
        self._site_files[name] = {
            "vhost": vhost_path, "rewrite": rewrite_file if rewrite["present"] else None,
            "proxy": proxy_files, "redirect": redirect_files, "cert": cert_file, "key": key_file,
            "user_ini": user_ini, "auth": auth_files, "root": root,
            "ols_detail": os.path.join(self.vhost_dir(), "detail", name + ".conf")
            if ws == "openlitespeed" else None,
        }
        return site

    # ---------------- databases ----------------

    def collect_databases(self):
        rows = self.db.rows("databases")
        if rows is None:
            self.warn("未找到 databases 表")
            return []
        servers = {}
        for s in self.db.rows("database_servers") or []:
            servers[s.get("id")] = s
        if self.with_secrets:
            plain = self.dec.decrypt_many([r.get("password") for r in rows])
        else:
            plain = [None] * len(rows)
        out = []
        self._db_rows = {}
        for r, pw in zip(rows, plain):
            name = str(r.get("name") or "")
            dbtype = r.get("type") or "MySQL"
            db_type = to_int(r.get("db_type"), 0)
            sid = to_int(r.get("sid"), 0)
            remote = None
            if sid and sid in servers:
                s = servers[sid]
                remote = {"id": sid, "host": s.get("db_host"), "port": to_int(s.get("db_port")),
                          "remark": s.get("ps"), "source": "server"}
            elif db_type == 1 or (db_type and not sid):
                cc = r.get("conn_config")
                try:
                    cc = json.loads(cc) if isinstance(cc, str) else (cc or {})
                except ValueError:
                    cc = {}
                remote = {"id": None, "host": cc.get("db_host"), "port": to_int(cc.get("db_port")),
                          "remark": None, "source": "inline"}
            elif sid:
                remote = {"id": sid, "host": None, "port": None, "remark": None, "source": "server"}
            raw_pw = r.get("password")
            if not self.with_secrets:
                state = "withheld"
            elif raw_pw in (None, ""):
                state = "empty"
            elif isinstance(raw_pw, str) and raw_pw.startswith(ENC_PREFIX):
                state = "decrypted" if pw else "encrypted_unreadable"
            else:
                state = "plain"
            item = {
                "id": r.get("id"),
                "site_id": r.get("pid") or None,
                "name": name,
                "type": dbtype,
                "username": r.get("username"),
                "password": pw if self.with_secrets else None,
                "password_state": state,
                "access": r.get("accept"),
                "remote_server": remote,
                "remark": r.get("ps"),
                "size_bytes": None,
                "dump": None,
            }
            out.append(item)
            self._db_rows[name] = r
        self._fill_db_sizes(out)
        return out

    # mysql 客户端相关 -------------------------------------------------

    def mysql_bin(self, tool):
        return which(tool, [os.path.join(self.server_root, "mysql/bin")])

    def _write_cnf(self, user, password):
        fd, path = tempfile.mkstemp(prefix="btx-", suffix=".cnf")
        try:
            os.fchmod(fd, 0o600)
            esc = str(password).replace("\\", "\\\\").replace('"', '\\"')
            body = "[client]\nuser=\"%s\"\npassword=\"%s\"\n" % (str(user).replace('"', '\\"'), esc)
            os.write(fd, body.encode("utf-8"))
        finally:
            os.close(fd)
        return path

    def mysql_root_password(self):
        pw = self.config_row().get("mysql_root")
        if isinstance(pw, str) and pw.startswith(ENC_PREFIX):
            pw = self.dec.one(pw)
        return pw

    def mysql_root_works(self):
        if self._mysql_root_ok is None:
            self._mysql_root_ok = False
            mysql = self.mysql_bin("mysql")
            pw = self.mysql_root_password()
            if mysql and pw:
                cnf = self._write_cnf("root", pw)
                try:
                    rc, out, _ = run_cmd([mysql, "--defaults-extra-file=" + cnf, "-N", "-B",
                                          "--connect-timeout=5", "-e", "SELECT 1"], timeout=20)
                    self._mysql_root_ok = (rc == 0 and out.strip() == "1")
                finally:
                    os.unlink(cnf)
        return self._mysql_root_ok

    def db_credentials(self, name):
        """返回可用于该库的 (user, password, is_root) 候选列表"""
        cands = []
        if self.mysql_root_works():
            cands.append(("root", self.mysql_root_password(), True))
        r = getattr(self, "_db_rows", {}).get(name)
        if r and r.get("username") and r.get("password"):
            pw = self.dec.one(r.get("password"))
            if pw:
                cands.append((r.get("username"), pw, False))
        return cands

    def _fill_db_sizes(self, dbs):
        local = [d for d in dbs if d["type"] == "MySQL" and not d["remote_server"]]
        if not local:
            return
        mysql = self.mysql_bin("mysql")
        if not mysql:
            self.warn("未找到 mysql 客户端, 跳过数据库大小统计")
            return
        sql = ("SELECT table_schema, COALESCE(SUM(data_length+index_length),0) "
               "FROM information_schema.tables GROUP BY table_schema")
        sizes = {}
        if self.mysql_root_works():
            cnf = self._write_cnf("root", self.mysql_root_password())
            try:
                rc, out, _ = run_cmd([mysql, "--defaults-extra-file=" + cnf, "-N", "-B",
                                      "--connect-timeout=5", "-e", sql], timeout=120)
            finally:
                os.unlink(cnf)
            if rc == 0:
                for line in out.splitlines():
                    parts = line.split("\t")
                    if len(parts) == 2:
                        sizes[parts[0]] = size_value(parts[1])
        else:
            # root 密码不可用 (面板记录可能已过期): 退而用各库自己的账号查询, 数量多时放弃
            if len(local) > 50:
                self.warn("面板记录的 MySQL root 密码不可用, 且数据库较多, 跳过大小统计")
                return
            failed = 0
            self.warn("面板记录的 MySQL root 密码不可用 (可能已在面板外修改), 数据库大小与导出将改用各库自身账号")
            for d in local:
                got = False
                for user, pw, _ in self.db_credentials(d["name"]):
                    cnf = self._write_cnf(user, pw)
                    try:
                        rc, out, _ = run_cmd([mysql, "--defaults-extra-file=" + cnf, "-N", "-B",
                                              "--connect-timeout=5", "-e", sql], timeout=60)
                    finally:
                        os.unlink(cnf)
                    if rc == 0:
                        got = True
                        for line in out.splitlines():
                            parts = line.split("\t")
                            if len(parts) == 2 and parts[0] == d["name"]:
                                sizes[parts[0]] = size_value(parts[1])
                        sizes.setdefault(d["name"], 0)
                        break
                if not got:
                    failed += 1
            if failed:
                self.warn("%d 个数据库无法统计大小 (MySQL 未运行或账号密码与面板记录不一致)" % failed)
        for d in local:
            if d["name"] in sizes:
                d["size_bytes"] = sizes[d["name"]]

    # ---------------- ftps / crons / plugins / firewall / docker ----------------

    def collect_ftps(self):
        rows = self.db.rows("ftps")
        if rows is None:
            return []
        plain = self.dec.decrypt_many([r.get("password") for r in rows]) if self.with_secrets \
            else [None] * len(rows)
        out = []
        for r, pw in zip(rows, plain):
            out.append({
                "id": r.get("id"),
                "site_id": r.get("pid") or None,
                "name": r.get("name"),
                "path": r.get("path"),
                "status": "enabled" if str(r.get("status")) == "1" else "disabled",
                "password": pw if self.with_secrets else None,
                "remark": r.get("ps"),
            })
        return out

    @staticmethod
    def cron_expr(ctype, where1, hour, minute):
        w1 = to_int(where1)
        h = to_int(hour, 0)
        m = to_int(minute, 0)
        if ctype == "day":
            return "%d %d * * *" % (m, h)
        if ctype == "day-n" and w1:
            return "%d %d */%d * *" % (m, h, w1)
        if ctype == "hour":
            return "%d * * * *" % m
        if ctype == "hour-n" and w1:
            return "%d */%d * * *" % (m, w1)
        if ctype == "minute-n" and w1:
            return "*/%d * * * *" % w1
        if ctype == "week" and w1 is not None:
            return "%d %d * * %d" % (m, h, w1 % 7)
        if ctype == "month" and w1:
            return "%d %d %d * *" % (m, h, w1)
        return None

    def collect_crons(self):
        rows = self.db.rows("crontab")
        if rows is None:
            return []
        out = []
        for r in rows:
            stype = r.get("sType")
            script = r.get("sBody") if "sBody" in r else None
            echo = r.get("echo")
            if not script and stype in (None, "", "toShell") and echo:
                # 旧版表结构没有 sBody: 读取宝塔生成的任务脚本
                f = os.path.join(self.server_root, "cron", os.path.basename(str(echo)))
                if os.path.isfile(f):
                    script = read_text(f, 1024 * 1024)
            expr = self.cron_expr(r.get("type"), r.get("where1"), r.get("where_hour"), r.get("where_minute"))
            notes = []
            if expr is None:
                notes.append("执行周期 %s 无法表示为标准 5 段 cron 表达式" % r.get("type"))
            if r.get("time_type") in ("sweek", "sday", "smonth"):
                notes.append("使用了宝塔的多时间点执行 (time_type=%s), cron_expr 仅为近似" % r.get("time_type"))
            if stype not in (None, "", "toShell", "toUrl"):
                notes.append("任务类型 %s 依赖宝塔内置脚本, 需在目标面板用对应功能重建" % stype)
            status = r.get("status")
            out.append({
                "id": r.get("id"),
                "name": r.get("name"),
                "type": stype,
                "schedule": {
                    "type": r.get("type"), "where1": r.get("where1"),
                    "where_hour": r.get("where_hour"), "where_minute": r.get("where_minute"),
                    "second": r.get("second") or None,
                    "time_type": r.get("time_type") or None,
                    "special_time": r.get("special_time") or None,
                    "time_set": r.get("time_set") or None,
                },
                "cron_expr": expr,
                "status": "enabled" if status is None or str(status) == "1" else "disabled",
                "script": script if script else None,
                "target": r.get("sName") or None,
                "backup_to": r.get("backupTo") or None,
                "keep": to_int(r.get("save")),
                "url": r.get("urladdress") or None,
                "echo": echo,
                "notes": notes,
            })
        return out

    def collect_plugins(self):
        out = []
        for f in sorted(glob.glob(os.path.join(self.panel_root, "plugin", "*", "info.json"))):
            d = read_json(f)
            dirname = os.path.basename(os.path.dirname(f))
            if not isinstance(d, dict):
                self.warn("插件 %s 的 info.json 无法解析" % dirname)
                out.append({"name": dirname, "title": None, "version": None})
                continue
            out.append({"name": d.get("name") or dirname, "title": d.get("title"),
                        "version": d.get("versions") or d.get("version")})
        return out

    def collect_firewall(self):
        res = {"rules": 0, "open_ports": [], "source": None}
        rows = self.db.rows("firewall_new")
        if rows:
            res["source"] = "firewall_new"
            res["rules"] = len(rows)
            for r in rows:
                res["open_ports"].append({
                    "port": str(r.get("ports")), "protocol": r.get("protocol") or "tcp",
                    "policy": r.get("types") or "accept", "source": r.get("address") or None,
                    "remark": r.get("brief") or None})
            return res
        rows = self.db.rows("firewall")
        if rows:
            res["source"] = "firewall"
            res["rules"] = len(rows)
            for r in rows:
                res["open_ports"].append({"port": str(r.get("port")), "protocol": "tcp",
                                          "policy": "accept", "source": None,
                                          "remark": r.get("ps") or None})
        return res

    def collect_docker(self):
        res = {"containers": None, "running": None, "bt_docker_sites": 0}
        rows = self.db.rows("docker_sites")
        if rows:
            res["bt_docker_sites"] = len(rows)
            self.warn("宝塔中有 %d 个 Docker 网站 (docker.db/docker_sites), 本工具不导出容器与编排" % len(rows))
        if shutil.which("docker"):
            rc, out, _ = run_cmd(["docker", "ps", "-a", "-q"], timeout=15)
            if rc == 0:
                res["containers"] = len([x for x in out.split() if x])
                rc2, out2, _ = run_cmd(["docker", "ps", "-q"], timeout=15)
                if rc2 == 0:
                    res["running"] = len([x for x in out2.split() if x])
        if res["containers"] is None and os.path.isdir("/var/lib/docker/containers"):
            try:
                res["containers"] = len(os.listdir("/var/lib/docker/containers"))
            except OSError:
                pass
        return res

    # ---------------- 汇总 ----------------

    def build(self):
        if hasattr(os, "geteuid") and os.geteuid() != 0:
            self.warn("当前不是 root 用户, 部分文件可能无法读取")
        host = self.host_info()
        sections = {}
        for key, fn, empty in (("sites", self.collect_sites, []),
                               ("databases", self.collect_databases, []),
                               ("ftps", self.collect_ftps, []),
                               ("crons", self.collect_crons, []),
                               ("plugins", self.collect_plugins, []),
                               ("firewall", self.collect_firewall, {"rules": 0, "open_ports": [], "source": None}),
                               ("docker", self.collect_docker, {"containers": None, "running": None,
                                                                "bt_docker_sites": 0})):
            try:
                sections[key] = fn()
            except Fatal:
                raise
            except Exception as e:
                self.warn("采集 %s 失败: %s" % (key, e))
                sections[key] = empty
        names = [p["name"] for p in sections["plugins"]]
        for pname, msg in (("btwaf", "已安装宝塔 WAF 插件, 其规则与黑白名单不会迁移"),
                           ("tamper_proof", "已安装防篡改插件, 导出站点文件前请确认其不影响读取"),
                           ("load_balance", "已安装负载均衡插件, 其 upstream 配置需人工迁移")):
            if pname in names:
                self.warn(msg)
        manifest = {
            "schema_version": SCHEMA_VERSION,
            "tool_version": TOOL_VERSION,
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "mode": "inspect",
            "secrets_included": self.with_secrets,
            "host": host,
            "source_tables": dict(self.db.used),
            "export": None,
            "sites": sections["sites"],
            "databases": sections["databases"],
            "ftps": sections["ftps"],
            "crons": sections["crons"],
            "plugins": sections["plugins"],
            "firewall": sections["firewall"],
            "docker": sections["docker"],
            "warnings": self.warnings,
        }
        return manifest


def redact(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if SENSITIVE_KEY_RE.search(str(k)) and isinstance(v, (str, int, float)) and v not in ("", None):
                out[k] = None
            else:
                out[k] = redact(v)
        return out
    if isinstance(obj, list):
        return [redact(x) for x in obj]
    return obj


# --------------------------------------------------------------------------
# 导出
# --------------------------------------------------------------------------

def is_inside(path, parent):
    path = os.path.realpath(path)
    parent = os.path.realpath(parent)
    return path == parent or path.startswith(parent.rstrip("/") + "/")


def check_output_location(target, collector, manifest):
    """拒绝把输出写到 /www 或任何 Web 可访问目录"""
    forbidden = ["/www", "/var/www", "/usr/share/nginx", "/srv/www", "/home/wwwroot",
                 collector.server_root]
    cfg = collector.config_row()
    if cfg.get("sites_path"):
        forbidden.append(str(cfg.get("sites_path")))
    for s in manifest.get("sites", []):
        if s.get("path"):
            forbidden.append(s["path"])
    for f in forbidden:
        if f and f != "/" and is_inside(target, f):
            raise Fatal("拒绝写入 %s: 位于 %s 之内 (面板目录或 Web 可访问目录), 请换到如 /root/bt-export 的位置"
                        % (target, f))


def path_excluded(rel, patterns):
    base = os.path.basename(rel)
    wrapped = "/" + rel + "/"
    for p in patterns:
        p = p.strip("/")
        if not p:
            continue
        if fnmatch.fnmatch(rel, p) or fnmatch.fnmatch(base, p):
            return True
        if "/" + p + "/" in wrapped:
            return True
    return False


def make_tarball(src, dest, patterns, warn):
    """把 src 目录打成 tar.gz (不跟随符号链接). 返回统计信息"""
    stats = {"files": 0, "bytes": 0, "skipped_special": 0, "excluded": 0, "errors": 0}
    src = src.rstrip("/") or "/"
    first_err = []
    with tarfile.open(dest, "w:gz", format=tarfile.PAX_FORMAT, compresslevel=6) as tar:
        def onerror(e):
            stats["errors"] += 1
            if len(first_err) < 3:
                first_err.append(str(e))

        for dirpath, dirnames, filenames in os.walk(src, topdown=True, followlinks=False, onerror=onerror):
            reldir = os.path.relpath(dirpath, src)
            reldir = "" if reldir == "." else reldir
            keep = []
            for d in sorted(dirnames):
                rel = os.path.join(reldir, d) if reldir else d
                if path_excluded(rel, patterns):
                    stats["excluded"] += 1
                    continue
                keep.append(d)
            dirnames[:] = keep
            entries = [(d, True) for d in keep] + [(f, False) for f in sorted(filenames)]
            for name, is_dir in entries:
                rel = os.path.join(reldir, name) if reldir else name
                full = os.path.join(dirpath, name)
                if not is_dir and path_excluded(rel, patterns):
                    stats["excluded"] += 1
                    continue
                try:
                    st = os.lstat(full)
                    mode = st.st_mode
                    if stat.S_ISSOCK(mode) or stat.S_ISFIFO(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode):
                        stats["skipped_special"] += 1
                        continue
                    tar.add(full, arcname=rel, recursive=False)
                    if stat.S_ISREG(mode):
                        stats["files"] += 1
                        stats["bytes"] += st.st_size
                except (OSError, IOError, tarfile.TarError) as e:
                    stats["errors"] += 1
                    if len(first_err) < 3:
                        first_err.append("%s: %s" % (rel, e))
    if stats["errors"]:
        warn("打包 %s 时有 %d 个条目读取失败 (例: %s)" % (src, stats["errors"], "; ".join(first_err)))
    return stats


class Exporter(object):
    def __init__(self, collector, manifest, args):
        self.c = collector
        self.m = manifest
        self.args = args
        self.out = os.path.abspath(args.output)

    def warn(self, msg):
        self.c.warn(msg)

    def _mk(self, rel):
        p = os.path.join(self.out, rel)
        if not os.path.isdir(p):
            os.makedirs(p, 0o700)
        return p

    def _copy(self, src, rel):
        dst = os.path.join(self.out, rel)
        self._mk(os.path.dirname(rel))
        with open(src, "rb") as fi, open(dst, "wb") as fo:
            shutil.copyfileobj(fi, fo)
        os.chmod(dst, 0o600)
        return rel

    def _write(self, rel, data):
        dst = os.path.join(self.out, rel)
        self._mk(os.path.dirname(rel))
        if isinstance(data, str):
            data = data.encode("utf-8")
        with open(dst, "wb") as f:
            f.write(data)
        os.chmod(dst, 0o600)
        return rel

    def prepare(self):
        check_output_location(self.out, self.c, self.m)
        if os.path.exists(self.out):
            if not os.path.isdir(self.out):
                raise Fatal("输出路径已存在且不是目录: %s" % self.out)
            if os.listdir(self.out):
                raise Fatal("输出目录非空, 为避免覆盖已有文件请换一个空目录: %s" % self.out)
        else:
            parent = os.path.dirname(self.out)
            if not os.path.isdir(parent):
                raise Fatal("输出目录的上级目录不存在: %s" % parent)
            os.mkdir(self.out, 0o700)
        try:
            os.chmod(self.out, 0o700)
        except OSError:
            pass

    def select_sites(self):
        all_sites = self.m["sites"]
        if self.args.sites:
            wanted = [x.strip() for x in self.args.sites.split(",") if x.strip()]
            by_name = dict((s["name"], s) for s in all_sites)
            missing = [w for w in wanted if w not in by_name]
            if missing:
                raise Fatal("以下站点在宝塔中不存在: %s" % ", ".join(missing))
            return [by_name[w] for w in wanted]
        return list(all_sites)

    def export_site(self, site):
        name = site["name"]
        files = self.c._site_files.get(name, {})
        d = "sites/" + safe_name(name)
        self._mk(d)
        b = {"dir": d, "vhost": None, "rewrite": None, "htaccess": None, "proxy": [], "redirect": [],
             "ssl_fullchain": None, "ssl_privkey": None, "user_ini": None, "dir_auth": [],
             "files_archive": None, "files_stats": None}

        def attempt(label, fn):
            try:
                return fn()
            except Exception as e:
                self.warn("站点 %s: 导出 %s 失败: %s" % (name, label, e))
                return None

        if files.get("vhost"):
            b["vhost"] = attempt("vhost", lambda: self._copy(files["vhost"], d + "/vhost.conf"))
            if files.get("ols_detail") and os.path.isfile(files["ols_detail"]):
                attempt("vhost detail", lambda: self._copy(files["ols_detail"], d + "/vhost.detail.conf"))
        if files.get("rewrite"):
            if self.c.webserver == "apache":
                b["htaccess"] = attempt("htaccess", lambda: self._copy(files["rewrite"], d + "/htaccess"))
            else:
                b["rewrite"] = attempt("rewrite", lambda: self._copy(files["rewrite"], d + "/rewrite.conf"))
        for kind in ("proxy", "redirect"):
            for f in files.get(kind) or []:
                rel = attempt(kind, lambda f=f, kind=kind: self._copy(
                    f, "%s/%s/%s" % (d, kind, safe_name(os.path.basename(f)))))
                if rel:
                    b[kind].append(rel)
        if files.get("cert"):
            b["ssl_fullchain"] = attempt("证书", lambda: self._copy(files["cert"], d + "/ssl/fullchain.pem"))
        if files.get("key") and self.c.with_secrets:
            b["ssl_privkey"] = attempt("私钥", lambda: self._copy(files["key"], d + "/ssl/privkey.pem"))
        if files.get("user_ini"):
            b["user_ini"] = attempt(".user.ini", lambda: self._copy(files["user_ini"], d + "/user.ini"))
        if self.c.with_secrets:
            for aname, afile in files.get("auth") or []:
                rel = attempt("目录保护密码文件", lambda aname=aname, afile=afile: self._copy(
                    afile, "%s/dir_auth/%s.htpasswd" % (d, aname)))
                if rel:
                    b["dir_auth"].append(rel)

        if self.args.with_files:
            src = site["path"]
            if not src or not os.path.isdir(src):
                self.warn("站点 %s: 目录不存在, 未导出文件" % name)
            elif os.path.realpath(src) in ("/", "/www", "/www/wwwroot", "/root", "/home"):
                self.warn("站点 %s: 站点目录为 %s, 范围过大, 已跳过文件打包" % (name, src))
            else:
                log("  打包站点文件: %s" % name)
                patterns = DEFAULT_EXCLUDES + list(self.args.exclude or [])
                dest = os.path.join(self.out, d, "files.tar.gz")
                try:
                    stats = make_tarball(src, dest, patterns, self.warn)
                    os.chmod(dest, 0o600)
                    b["files_archive"] = d + "/files.tar.gz"
                    b["files_stats"] = stats
                except Exception as e:
                    self.warn("站点 %s: 文件打包失败: %s" % (name, e))
                    if os.path.exists(dest):
                        os.unlink(dest)
        site["bundle"] = b

    def select_databases(self, sites):
        dbs = self.m["databases"]
        if self.args.databases:
            wanted = [x.strip() for x in self.args.databases.split(",") if x.strip()]
            names = set(d["name"] for d in dbs)
            for w in wanted:
                if w not in names:
                    self.warn("数据库 %s 在宝塔中不存在, 已跳过" % w)
            return [d for d in dbs if d["name"] in wanted]
        if self.args.sites:
            ids = set(s["id"] for s in sites)
            chosen = [d for d in dbs if d.get("site_id") in ids]
            if not chosen:
                self.warn("所选站点在宝塔中没有关联的数据库 (databases.pid), 如需导出请用 --databases 指定库名")
            return chosen
        return list(dbs)

    def dump_database(self, d):
        name = d["name"]
        if d["type"] != "MySQL":
            self.warn("数据库 %s 类型为 %s, 本工具只导出 MySQL, 已跳过" % (name, d["type"]))
            return
        if d["remote_server"]:
            self.warn("数据库 %s 位于远程数据库服务器, 未导出, 请在该服务器上单独迁移" % name)
            return
        dump_bin = self.c.mysql_bin("mysqldump")
        if not dump_bin:
            self.warn("未找到 mysqldump, 数据库 %s 未导出" % name)
            return
        creds = self.c.db_credentials(name)
        if not creds:
            self.warn("数据库 %s 未导出: 面板记录的 root 密码与该库账号密码均不可用 (或 MySQL 未运行)" % name)
            return
        rc_h, help_out, _ = run_cmd([dump_bin, "--help"], timeout=15)
        extra = []
        if rc_h == 0 and "set-gtid-purged" in help_out:
            extra.append("--set-gtid-purged=OFF")
        rel = "databases/%s.sql.gz" % safe_name(name)
        self._mk("databases")
        dest = os.path.join(self.out, rel)
        last_err = ""
        for user, pw, is_root in creds:
            cnf = self.c._write_cnf(user, pw)
            errf = tempfile.TemporaryFile()
            ok = False
            try:
                cmd = [dump_bin, "--defaults-extra-file=" + cnf, "--single-transaction", "--routines",
                       "--triggers", "--hex-blob", "--default-character-set=utf8mb4"] + extra
                if not is_root:
                    cmd.append("--no-tablespaces")
                cmd.append(name)
                log("  导出数据库: %s" % name)
                p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errf, stdin=subprocess.PIPE)
                p.stdin.close()
                size = 0
                with open(dest, "wb") as raw:
                    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, compresslevel=6, mtime=0) as gz:
                        while True:
                            chunk = p.stdout.read(1024 * 1024)
                            if not chunk:
                                break
                            size += len(chunk)
                            gz.write(chunk)
                rc = p.wait()
                errf.seek(0)
                last_err = errf.read(2000).decode("utf-8", "replace").strip()
                ok = (rc == 0 and size > 0)
            except Exception as e:
                last_err = str(e)
            finally:
                errf.close()
                os.unlink(cnf)
            if ok:
                os.chmod(dest, 0o600)
                d["dump"] = rel
                if not is_root:
                    self.warn("数据库 %s 使用库自身账号导出 (面板记录的 root 密码不可用), "
                              "存储过程/函数可能因权限不足而缺失" % name)
                return
            if os.path.exists(dest):
                os.unlink(dest)
        last_err = re.sub(r"\s+", " ", last_err)[:300]
        self.warn("数据库 %s 导出失败: %s" % (name, last_err or "未知错误"))

    def run(self):
        self.prepare()
        os.umask(0o077)
        sites = self.select_sites()
        for s in sites:
            log("导出站点配置: %s" % s["name"])
            try:
                self.export_site(s)
            except Exception as e:
                self.warn("站点 %s 导出失败: %s" % (s["name"], e))
        self.m["sites"] = sites

        dumped = []
        if self.args.with_db:
            for d in self.select_databases(sites):
                try:
                    self.dump_database(d)
                except Exception as e:
                    self.warn("数据库 %s 导出失败: %s" % (d["name"], e))
                if d.get("dump"):
                    dumped.append(d["name"])

        for c in self.m["crons"]:
            c["script_file"] = None
            if c.get("type") == "toShell" and c.get("script"):
                try:
                    body = c["script"]
                    if not body.endswith("\n"):
                        body += "\n"
                    c["script_file"] = self._write("cron/%s.sh" % safe_name(c["id"]), body)
                except Exception as e:
                    self.warn("计划任务 %s 脚本写出失败: %s" % (c.get("id"), e))

        self.m["mode"] = "export"
        self.m["export"] = {
            "selected_sites": [s["name"] for s in sites],
            "all_sites": not bool(self.args.sites),
            "with_files": bool(self.args.with_files),
            "with_db": bool(self.args.with_db),
            "with_secrets": bool(self.c.with_secrets),
            "dumped_databases": dumped,
            "excludes": DEFAULT_EXCLUDES + list(self.args.exclude or []),
        }
        self._write("manifest.json", json.dumps(self.m, ensure_ascii=False, indent=2, sort_keys=False) + "\n")
        self.write_sums()

    def write_sums(self):
        lines = []
        for dirpath, dirnames, filenames in os.walk(self.out):
            dirnames.sort()
            for fn in sorted(filenames):
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, self.out)
                if rel == "SHA256SUMS":
                    continue
                lines.append("%s  %s" % (sha256_file(full), rel))
        self._write("SHA256SUMS", "\n".join(lines) + "\n")


# --------------------------------------------------------------------------
# 输出
# --------------------------------------------------------------------------

def print_summary(m):
    h = m["host"]
    w = sys.stdout.write
    w("宝塔面板盘点摘要  (生成时间 %s)\n" % m["generated_at"])
    w("=" * 72 + "\n")
    w("系统: %s  内核 %s  %s\n" % (h.get("os"), h.get("kernel"), h.get("arch")))
    w("面板: %s  (数据库布局: %s)\n" % (h.get("panel_version") or "未知",
                                   "分库 data/db/*.db" if h.get("db_layout") == "split" else "单库 default.db"))
    w("Web 服务器: %s %s\n" % (h.get("webserver"), h.get("webserver_version") or ""))
    w("PHP: %s\n" % (", ".join(p["id"] for p in h.get("php_versions", [])) or "无"))
    w("MySQL: %s\n" % (h.get("mysql_version") or "未安装/未知"))
    fw = m.get("firewall") or {}
    dk = m.get("docker") or {}
    w("\n数量: 网站 %d  数据库 %d  FTP %d  计划任务 %d  插件 %d  防火墙规则 %d  Docker 容器 %s\n" % (
        len(m["sites"]), len(m["databases"]), len(m["ftps"]), len(m["crons"]), len(m["plugins"]),
        fw.get("rules", 0), dk.get("containers") if dk.get("containers") is not None else "未知"))

    w("\n网站\n" + "-" * 72 + "\n")
    cols = [("名称", 26), ("域名", 30), ("PHP", 6), ("SSL到期", 12), ("伪静态", 6), ("反代", 4)]
    w(" ".join(pad(t, n) for t, n in cols) + "\n")
    for s in m["sites"]:
        doms = [d["name"] if d["port"] in (80, 443) else "%s:%s" % (d["name"], d["port"]) for d in s["domains"]]
        dom_txt = ", ".join(doms[:2]) + (" +%d" % (len(doms) - 2) if len(doms) > 2 else "")
        ssl_txt = "-"
        if s["ssl"]["enabled"]:
            ssl_txt = (s["ssl"]["not_after"] or "未知")[:10]
        row = [clip(s["name"], 26), clip(dom_txt, 30), s["php_version"] or "-", ssl_txt,
               "是" if s["rewrite"]["present"] else "否", "是" if s["proxies"] else "否"]
        w(" ".join(pad(v, n) for v, (_, n) in zip(row, cols)) + "\n")
        for note in s["compat"]["notes"]:
            w("    ! %s\n" % note)
    if not m["sites"]:
        w("(无)\n")

    w("\n数据库\n" + "-" * 72 + "\n")
    for d in m["databases"]:
        size = "%.1f MB" % (d["size_bytes"] / 1048576.0) if d["size_bytes"] is not None else "大小未知"
        where = "远程" if d["remote_server"] else "本地"
        w("%s %s %s %s\n" % (pad(clip(d["name"], 30), 30), pad(d["type"], 10), pad(where, 6), size))
    if not m["databases"]:
        w("(无)\n")

    w("\n计划任务\n" + "-" * 72 + "\n")
    for c in m["crons"]:
        w("%s %s %s %s\n" % (pad(str(c["id"]), 5), pad(c["type"] or "-", 12),
                             pad(c["cron_expr"] or "(非标准)", 16), clip(c["name"] or "", 36)))
    if not m["crons"]:
        w("(无)\n")

    if m["plugins"]:
        w("\n插件: %s\n" % ", ".join("%s(%s)" % (p["name"], p["version"] or "?") for p in m["plugins"]))
    if m["warnings"]:
        w("\n警告\n" + "-" * 72 + "\n")
        for x in m["warnings"]:
            w("  * %s\n" % x)


def build_parser():
    p = argparse.ArgumentParser(
        prog="bt-export.py",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        description="宝塔面板只读盘点 / 迁移导出工具。只读取宝塔数据, 不修改 /www, 不启停任何服务。",
        epilog="示例:\n"
               "  python3 bt-export.py --summary\n"
               "  python3 bt-export.py --inspect -o /root/bt-inspect.json\n"
               "  python3 bt-export.py --export -o /root/bt-bundle --sites example.com --with-files --with-db\n"
               "  python3 bt-export.py --export -o /root/bt-bundle --all --with-secrets\n")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true", help="输出 JSON 盘点报告 (默认模式, 不含密码)")
    mode.add_argument("--summary", action="store_true", help="输出中文可读摘要")
    mode.add_argument("--export", action="store_true", help="导出迁移包到 -o 指定的目录")
    p.add_argument("-o", "--output", metavar="PATH", help="--inspect 时为输出文件; --export 时为迁移包目录 (必须为空或不存在)")
    sel = p.add_mutually_exclusive_group()
    sel.add_argument("--sites", metavar="A,B", help="只导出指定站点 (逗号分隔的宝塔站点名)")
    sel.add_argument("--all", action="store_true", help="导出全部站点 (--export 的默认行为)")
    p.add_argument("--databases", metavar="A,B", help="配合 --with-db: 只导出指定数据库 (默认: 所选站点关联的库, 或 --all 时全部)")
    p.add_argument("--with-files", action="store_true", help="打包站点目录为 files.tar.gz")
    p.add_argument("--with-db", action="store_true", help="用 mysqldump 导出本地 MySQL 数据库")
    p.add_argument("--with-secrets", action="store_true", help="在输出中包含数据库/FTP 密码与 SSL 私钥 (请妥善保管输出)")
    p.add_argument("--exclude", metavar="PATTERN", action="append", default=[],
                   help="打包站点文件时额外排除的通配模式, 可重复 (默认已排除 runtime/cache, *.log, node_modules/.cache)")
    p.add_argument("--sizes", action="store_true", help="用 du 统计每个站点目录大小 (较慢)")
    p.add_argument("--panel-root", metavar="DIR",
                   default=os.environ.get("BT_PANEL_ROOT", DEFAULT_PANEL_ROOT),
                   help="宝塔面板目录 (默认 /www/server/panel, 也可用环境变量 BT_PANEL_ROOT)")
    p.add_argument("--version", action="version", version="bt-export " + TOOL_VERSION)
    return p


def force_utf8_stdio():
    """旧系统 (LANG=C) 下 Python 3.6 的标准输出是 ASCII, 中文会报错: 统一改为 UTF-8"""
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        try:
            if (stream.encoding or "").lower().replace("-", "") != "utf8":
                setattr(sys, name, io.TextIOWrapper(stream.buffer, encoding="utf-8",
                                                    errors="replace", line_buffering=True))
        except (AttributeError, ValueError):
            pass


def main(argv=None):
    force_utf8_stdio()
    args = build_parser().parse_args(argv)
    try:
        if args.export and not args.output:
            raise Fatal("--export 需要用 -o 指定输出目录")
        if not args.export and (args.with_files or args.with_db):
            raise Fatal("--with-files / --with-db 只能与 --export 一起使用")
        if args.with_secrets and not args.export:
            raise Fatal("--with-secrets 只能与 --export 一起使用 (盘点报告不输出密码)")
        collector = Collector(args)
        atexit.register(collector.db.close)
        manifest = collector.build()

        if args.export:
            if args.with_secrets:
                log("注意: 已启用 --with-secrets, 迁移包将包含明文密码与私钥, 请妥善保管并在迁移后删除。")
            Exporter(collector, manifest, args).run()
            log("迁移包已写入: %s  (站点 %d 个, 警告 %d 条)" % (
                os.path.abspath(args.output), len(manifest["sites"]), len(manifest["warnings"])))
        elif args.summary:
            print_summary(manifest)
        else:
            text = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
            if args.output:
                target = os.path.abspath(args.output)
                check_output_location(target, collector, manifest)
                if os.path.isdir(target):
                    raise Fatal("-o 指定的是目录, --inspect 需要文件路径: %s" % target)
                fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "wb") as f:
                    f.write(text.encode("utf-8"))
                log("盘点报告已写入: %s" % target)
            else:
                try:
                    sys.stdout.buffer.write(text.encode("utf-8"))
                except AttributeError:
                    sys.stdout.write(text)
        return 0
    except Fatal as e:
        log("错误: %s" % e)
        return 2
    except KeyboardInterrupt:
        log("已中断")
        return 2
    except BrokenPipeError:
        return 0
    except Exception as e:  # 未预期的错误
        log("致命错误: %s: %s" % (type(e).__name__, e))
        return 2


if __name__ == "__main__":
    sys.exit(main())
