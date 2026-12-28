#!/usr/bin/env python3
"""Compile the production native core for three SDKs, run fake-only host fixtures. No app build."""
from pathlib import Path
import gzip, http.server, json, os, subprocess, threading, time
from datetime import datetime, timedelta, timezone
os.umask(0o077)
root = Path(__file__).resolve().parent.parent
out = Path(os.environ.get('MR_GUIDE_FIXTURE_OUTPUT', str(root / 'test-output')))
out.mkdir(exist_ok=True)
xml = b'''<?xml version="1.0" encoding="UTF-8"?><tv><channel id="trusted"><display-name>News</display-name></channel><programme channel="trusted" start="20261024110000 +0000" stop="20261024140000 +0000"><title>News &amp; weather</title><desc><![CDATA[Details]]></desc></programme><programme channel="trusted" start="20261024130000 +0000"><title>Next</title></programme><programme channel="trusted" start="20261024140000 +0000" stop="20261024150000 +0000"><title>Later</title></programme><programme channel="alternate" start="20261024120000 +0000" stop="20261024160000 +0000"><title>Never fill gaps</title></programme></tv>'''
gap = b'<programme channel="gap" start="20261024110000 +0000" stop="20261024113000 +0000"><title>Ended</title></programme><programme channel="gap" start="20261024130000 +0000" stop="20261024140000 +0000"><title>After gap</title></programme>'
xml = xml.replace(b'</tv>', gap + b'</tv>')
page_rows = []
for n in range(130):
    start = datetime(2026, 10, 24, 12, tzinfo=timezone.utc) + timedelta(minutes=n)
    stop = start + timedelta(minutes=1)
    page_rows.append(f'<programme channel="pages" start="{start:%Y%m%d%H%M%S} +0000" stop="{stop:%Y%m%d%H%M%S} +0000"><title>Slot {n}</title><desc>Details {n}</desc></programme>')
pages = ('<tv>' + ''.join(page_rows) + '</tv>').encode()
resource_rows = []
for n in range(4096):
    start = datetime(2026, 10, 24, 12, tzinfo=timezone.utc) + timedelta(minutes=n)
    stop = start + timedelta(minutes=1)
    resource_rows.append(f'<programme channel="resources" start="{start:%Y%m%d%H%M%S} +0000" stop="{stop:%Y%m%d%H%M%S} +0000"><title>Slot {n}</title><desc>{n:08d}' + 'x' * 1800 + '</desc></programme>')
resources = ('<tv>' + ''.join(resource_rows) + '</tv>').encode()
packed = gzip.compress(xml)
bad = bytearray(packed); bad[-8] ^= 1
routes = {'/resources': resources, '/pages': pages, '/plain': xml, '/slow': xml, '/split-gzip': packed[:3] + b'\x04' + packed[4:10] + (65530).to_bytes(2, 'little') + b'x' * 65530 + packed[10:], '/chunks': xml, '/gzip': packed, '/members': gzip.compress(xml[:len(xml)//2]) + gzip.compress(xml[len(xml)//2:]), '/bad-crc': bytes(bad), '/truncated-gzip': packed[:-3], '/malformed': xml[:-5], '/dtd': b'<!DOCTYPE tv [<!ENTITY x "attack">]>' + xml[38:], '/attributes': b'<tv long="' + b'a' * 70000 + b'"/>', '/empty': b'<tv/>', '/ended': xml.replace(b'20261024', b'20261001'), '/secret': xml.replace(b'News &amp; weather', b'canary-secret'), '/false-positive': xml.replace(b'News &amp; weather', b'fixture News'), '/uncertain': xml.replace(b'News &amp; weather', b'News short-sig'), '/uncertain-encoded': xml.replace(b'News &amp; weather', b'News short%2Dsig'), '/uncertain-word': xml.replace(b'News &amp; weather', b'News short-signal'), '/depth': b'<tv>' + b'<x>' * 33 + b'</x>' * 33 + b'</tv>', '/html': b'<html><body>login</body></html>'}
# Labelled gzip, so URLSession unpacks them. 32 MiB is the limit on the wire and 64 MiB unpacked.
MIB = 1024 * 1024
labelled = {'/http-gzip': packed, '/double-gzip': gzip.compress(packed), '/asks-gzip': packed, '/cut-http-gzip': packed[:len(packed) // 2], '/gzip-40': gzip.compress(b' ' * (40 * MIB) + b'</tv>'), '/gzip-65': gzip.compress(b' ' * (64 * MIB + 1)), '/gzip-long': packed, '/gzip-script': gzip.compress(xml + b'<script/>'), '/gzip-500': packed, '/gzip-slow': packed, '/plain-as-gzip-always': xml}
routes.update(labelled); routes['/plain-33'] = b' ' * (32 * MIB + 1)
# What URLSession can't read, sent only to who asks for gzip. Anyone else gets the guide plain.
unreadable = {'/plain-as-gzip': xml, '/gzip-parts': routes['/members'], '/gzip-cut': packed[:len(packed) // 2], '/gzip-then-slow': xml}
asked = {}
body_xml = xml[xml.index(b'<tv>'):]
dtd_requests = 0
held_started = threading.Event()
held_release = threading.Event()
for label, separator in [('space', b' '), ('tab', b'\t'), ('lf', b'\n'), ('cr', b'\r')]:
    for encoding in ['UTF-8', 'ISO-8859-1']:
        routes['/encoding-' + label + '-' + encoding] = b'<?xml' + separator + b"version = '1.0'" + separator + b"encoding = '" + encoding.encode() + b"' standalone = 'no' ?>" + body_xml
routes['/encoding-quoted'] = b'<?xml version="1.0" encoding="utf-8"?>' + body_xml
routes['/doctype-duplicate'] = b'<!DOCTYPE tv SYSTEM "xmltv.dtd"><!DOCTYPE tv SYSTEM "xmltv.dtd">' + body_xml
routes['/doctype-late'] = body_xml.replace(b'<tv>', b'<tv><!DOCTYPE tv SYSTEM "xmltv.dtd">')
routes['/doctype-large'] = b'<!DOCTYPE tv SYSTEM "' + b'x' * 65536 + b'">' + body_xml
routes['/entity'] = b'<!ENTITY x "attack">' + body_xml
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_GET(self):
        global dtd_requests
        gzipped = self.headers.get('Accept-Encoding') == 'gzip'
        asked.setdefault(self.path, []).append(self.headers.get('Accept-Encoding'))
        if self.path == '/dtd-count':
            body = str(dtd_requests).encode()
        elif self.path.startswith('/asked/'):
            body = ' '.join(asked.get(self.path[6:], [])).encode()
        elif self.path in unreadable:
            body = unreadable[self.path] if gzipped else xml
        elif self.path == '/held-state':
            body = b'yes' if held_started.is_set() else b'no'
        elif self.path == '/release-held':
            held_release.set(); body = b'ok'
        elif self.path == '/xmltv.dtd':
            dtd_requests += 1; body = b'<!ENTITY attack "forbidden">'
        elif self.path in ['/doctype-system', '/doctype-public']:
            url = ('http://127.0.0.1:' + str(self.server.server_port) + '/xmltv.dtd').encode()
            head = b'<!DOCTYPE tv SYSTEM "' + url + b'">' if self.path == '/doctype-system' else b"<!DOCTYPE tv PUBLIC '-//XMLTV//DTD XMLTV//EN' '" + url + b"'>"
            body = head + body_xml
        elif self.path == '/held':
            body = xml
        else:
            body = routes.get(self.path, b'')
        if self.path == '/redirect':
            self.send_response(302); self.send_header('Location', '/forbidden-follow'); self.end_headers(); return
        if self.path == '/forbidden-follow': raise RuntimeError('native followed redirect')
        if self.path == '/login': self.send_response(401); self.end_headers(); return
        if self.path == '/asks-gzip' and self.headers.get_all('Accept-Encoding') != ['gzip']: self.send_response(406); self.end_headers(); return
        self.send_response(500 if self.path == '/gzip-500' else 200)
        if self.path in labelled or self.path in unreadable and gzipped: self.send_header('Content-Encoding', 'gzip')
        # An answer without a length ends where the server hangs up.
        if self.path not in ['/chunks', '/cut-http-gzip', '/plain-33']: self.send_header('Content-Length', str(32 * MIB + 1 if self.path == '/gzip-long' else len(body)))
        self.end_headers()
        if self.path == '/held':
            self.wfile.write(body[:20]); self.wfile.flush(); held_started.set()
            held_release.wait(20)
            try: self.wfile.write(body[20:]); self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError): pass
            return
        size = 65536 if len(body) > MIB else 1 if self.path == '/chunks' else 19
        for at in range(0, len(body), size):
            try:
                self.wfile.write(body[at:at+size]); self.wfile.flush()
                if self.path in ['/slow', '/gzip-slow']: time.sleep(0.02)
                if self.path == '/gzip-then-slow' and not gzipped: time.sleep(0.1)
            except (BrokenPipeError, ConnectionResetError): break
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
records = []
def run(name, command):
    start = time.monotonic()
    result = subprocess.run(command, cwd=root, text=True, capture_output=True, timeout=180)
    (out / (name + '.stdout')).write_text(result.stdout)
    (out / (name + '.stderr')).write_text(result.stderr)
    record = {'name': name, 'command': command, 'exit': result.returncode, 'seconds': time.monotonic() - start}
    records.append(record); (out / 'commands.json').write_text(json.dumps(records, indent=2))
    if result.returncode: raise SystemExit(name + ' failed. See classified owned output.')
try:
    for sdk, target, tag in [('macosx', 'arm64-apple-macos14.0', 'mac'), ('iphonesimulator', 'arm64-apple-ios16.4-simulator', 'sim'), ('iphoneos', 'arm64-apple-ios16.4', 'device')]:
        sdkpath = subprocess.check_output(['xcrun', '--sdk', sdk, '--show-sdk-path'], text=True).strip()
        obj = str(out / ('system-' + tag + '.o'))
        run('c-' + tag, ['xcrun', '--sdk', sdk, 'clang', '-isysroot', sdkpath, '-target', target, '-std=c11', '-Wall', '-Wextra', '-Werror', 'ios/core/guide_system.c', 'ios/core/guide_disk.c', 'test/disk.c', '-Iios/core', '-lz', '-lsqlite3', '-o', str(out / ('disk-' + tag))])
        run('system-object-' + tag, ['xcrun', '--sdk', sdk, 'clang', '-isysroot', sdkpath, '-target', target, '-std=c11', '-Wall', '-Wextra', '-Werror', '-c', 'ios/core/guide_system.c', '-o', obj])
        disk_obj = str(out / ('disk-' + tag + '.o'))
        run('disk-object-' + tag, ['xcrun', '--sdk', sdk, 'clang', '-isysroot', sdkpath, '-target', target, '-std=c11', '-Wall', '-Wextra', '-Werror', '-c', 'ios/core/guide_disk.c', '-o', disk_obj])
        sources = sorted(str(p.relative_to(root)) for p in (root / 'ios').glob('*.swift') if p.name != 'GuideModule.swift')
        run('swift-' + tag, ['xcrun', '--sdk', sdk, 'swiftc', '-swift-version', '5', '-sdk', sdkpath, '-target', target, '-parse-as-library', '-import-objc-header', 'ios/core/guide_system.h', *sources, *sorted(str(p.relative_to(root)) for p in (root / 'test').glob('*.swift')), obj, disk_obj, '-lz', '-lsqlite3', '-o', str(out / ('fixtures-' + tag))])
        if tag == 'mac':
            run('disk-observed', [str(out / 'disk-mac'), str(out / 'disk-scratch')])
            run('fixtures-mac', [str(out / 'fixtures-mac'), str(out / 'scratch'), 'http://127.0.0.1:' + str(server.server_port)])
    print(json.dumps({'sdkCompileLinks': 6, 'productionMacFixtures': 'pass', 'iOSRuntime': False, 'expoBindingCompiled': False}))
finally:
    server.shutdown(); server.server_close()
