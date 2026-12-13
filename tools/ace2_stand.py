"""Стенд приёмки ACE 2.0: два origin, редирект, CORS и без CORS.

  http://127.0.0.1/     → test/ace2/site/   (origin A: «сайт с плеером»)
  http://127.0.0.2/     → test/ace2/cdn/    (origin B: «чужой хост»)
  /media/<f>      (оба origin)    → test/ace2/media/, без ACAO
  /cors/<f>       (оба origin)    → то же + Access-Control-Allow-Origin: *
  /redir/<f>      (только A)      → 302 на B /media/<f>  (свой URL → чужой ответ без CORS)
  /redir-cors/<f> (только A)      → 302 с ACAO на B /cors/<f>

Оба origin слушают порт 80 на разных loopback-адресах: Firefox не сопоставляет
host-паттерны с явным портом (http://host:8810/* не даёт доступа), поэтому стенд
с нестандартными портами для проверки белого списка непригоден.
Перед запуском порт 80 на 127.0.0.1/127.0.0.2 должен быть свободен.

Только для тестов: в продукте стенда нет. Запуск: python tools/ace2_stand.py
"""
import http.server
import pathlib
import sys
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent / 'test' / 'ace2'
HOST_A = '127.0.0.1'
HOST_B = '127.0.0.2'
PORT = 80
MIME = {'.mp4': 'video/mp4', '.wav': 'audio/wav'}


class Stand(http.server.SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def __init__(self, req, addr, server, base, redirects):
        self.acao = False
        self.extra_headers = []
        self.allow_range = False
        self.redirects = redirects
        super().__init__(req, addr, server, directory=str(base))

    def send_file(self, path):
        try:
            data = path.read_bytes()
        except OSError:
            self.send_error(404)
            return
        total = len(data)
        start, end = 0, total - 1
        status = 200
        rng = self.headers.get('Range') if self.allow_range else None
        if rng and rng.startswith('bytes='):
            parts = rng[6:].split(',')[0].split('-')
            try:
                if parts[0]:
                    start = int(parts[0])
                    end = int(parts[1]) if len(parts) > 1 and parts[1] else total - 1
                elif len(parts) > 1 and parts[1]:
                    start = max(0, total - int(parts[1]))
                    end = total - 1
                end = min(end, total - 1)
                if start < 0 or start > end or start >= total:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{total}')
                    self.end_headers()
                    return
                status = 206
            except ValueError:
                start, end = 0, total - 1
        chunk = data[start : end + 1]
        self.send_response(status)
        if self.acao:
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Vary', 'Origin')
        if self.allow_range:
            self.send_header('Accept-Ranges', 'bytes')
        if status == 206:
            self.send_header('Content-Range', f'bytes {start}-{end}/{total}')
        for k, v in self.extra_headers:
            self.send_header(k, v)
        self.send_header('Content-Type', MIME.get(path.suffix.lower(), 'application/octet-stream'))
        self.send_header('Content-Length', str(len(chunk)))
        self.send_header('Last-Modified', self.date_time_string(path.stat().st_mtime))
        self.end_headers()
        if self.command == 'HEAD':
            return
        try:
            self.wfile.write(chunk)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass

    def do_GET(self):
        parts = self.path.split('?', 1)
        p = parts[0]
        qs = ('?' + parts[1]) if len(parts) > 1 else ''
        for prefix, target in self.redirects.items():
            if p.startswith(prefix):
                self.send_response(302)
                self.send_header('Location', target + p[len(prefix):] + qs)
                self.send_header('Content-Length', '0')
                if 'cors' in prefix:
                    self.send_header('Access-Control-Allow-Origin', '*')
                if prefix == '/redir-cookie/':
                    self.send_header('Set-Cookie', 'edge_affinity=1; Path=/')
                self.end_headers()
                return
        if p.startswith('/redir-doc/'):
            self.send_response(302)
            self.send_header('Location', f'http://{HOST_B}/embed.html' + qs)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        if p.startswith('/cors-head-only/'):
            media = (ROOT / 'media').resolve()
            f = (media / p[len('/cors-head-only/'):]).resolve()
            if media not in f.parents:
                self.send_error(403)
                return
            self.acao = (self.command == 'HEAD')
            self.send_file(f)
            return
        if p.startswith('/cors-no-head/'):
            media = (ROOT / 'media').resolve()
            f = (media / p[len('/cors-no-head/'):]).resolve()
            if media not in f.parents:
                self.send_error(403)
                return
            if self.command == 'HEAD':
                self.send_response(405)
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Vary', 'Origin')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            self.acao = True
            self.allow_range = True
            self.send_file(f)
            return
        if p.startswith('/cors-head405-no-acao/'):
            media = (ROOT / 'media').resolve()
            f = (media / p[len('/cors-head405-no-acao/'):]).resolve()
            if media not in f.parents:
                self.send_error(403)
                return
            if self.command == 'HEAD':
                self.send_response(405)
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            self.acao = True
            self.allow_range = True
            self.send_file(f)
            return
        for prefix, acao, rng, extra in (
            ('/media/', False, False, []),
            ('/cors/', True, False, []),
            ('/range/', False, True, []),
            ('/cache/', False, True, [('Cache-Control', 'public, max-age=3600')]),
            ('/private/', False, False, [('Cache-Control', 'private, max-age=60')]),
            ('/setcookie/', False, False, [('Set-Cookie', 'priv=1; Path=/')]),
        ):
            if p.startswith(prefix):
                media = (ROOT / 'media').resolve()
                f = (media / p[len(prefix):]).resolve()
                if media not in f.parents:
                    self.send_error(403)
                    return
                self.acao = acao
                self.allow_range = rng
                self.extra_headers = extra
                self.send_file(f)
                return
        super().do_GET()

    do_HEAD = do_GET

    def log_message(self, *a):
        pass


def handler(base, redirects):
    def make(req, addr, server):
        return Stand(req, addr, server, base, redirects)

    return make


def main():
    try:
        a = http.server.ThreadingHTTPServer(
            (HOST_A, PORT),
            handler(ROOT / 'site', {
                '/redir/': f'http://{HOST_B}/media/',
                '/redir-cookie/': f'http://{HOST_B}/range/',
                '/redir-final-setcookie/': f'http://{HOST_B}/setcookie/',
                '/redir-private/': f'http://{HOST_B}/private/',
                '/redir-same/': f'http://{HOST_A}/media/',
                '/redir-cors/': f'http://{HOST_B}/cors/',
                '/redir-cors-no-head/': f'http://{HOST_B}/cors-no-head/',
                '/redir-head405-getcors/': f'http://{HOST_B}/cors-head405-no-acao/',
                '/redir-range/': f'http://{HOST_B}/range/',
            }),
        )
        b = http.server.ThreadingHTTPServer((HOST_B, PORT), handler(ROOT / 'cdn', {}))
    except OSError as e:
        print(f'ace2 stand: не занять порт {PORT} на {HOST_A}/{HOST_B} — {e}. Освободите порт 80.', flush=True)
        sys.exit(1)
    threading.Thread(target=a.serve_forever, daemon=True).start()
    threading.Thread(target=b.serve_forever, daemon=True).start()
    print(f'ace2 stand: A=http://{HOST_A}/ B=http://{HOST_B}/', flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == '__main__':
    main()
