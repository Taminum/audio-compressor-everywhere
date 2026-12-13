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
        self.redirects = redirects
        super().__init__(req, addr, server, directory=str(base))

    def send_file(self, path):
        try:
            data = path.read_bytes()
        except OSError:
            self.send_error(404)
            return
        self.send_response(200)
        if self.acao:
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Vary', 'Origin')
        self.send_header('Content-Type', MIME.get(path.suffix.lower(), 'application/octet-stream'))
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Last-Modified', self.date_time_string(path.stat().st_mtime))
        self.end_headers()
        if self.command == 'HEAD':
            return
        try:
            self.wfile.write(data)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass

    def do_GET(self):
        p = self.path.split('?')[0]
        for prefix, target in self.redirects.items():
            if p.startswith(prefix):
                self.send_response(302)
                self.send_header('Location', target + p[len(prefix):])
                self.send_header('Content-Length', '0')
                if 'cors' in prefix:
                    self.send_header('Access-Control-Allow-Origin', '*')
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
        for prefix, acao in (('/media/', False), ('/cors/', True)):
            if p.startswith(prefix):
                media = (ROOT / 'media').resolve()
                f = (media / p[len(prefix):]).resolve()
                if media not in f.parents:
                    self.send_error(403)
                    return
                self.acao = acao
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
                '/redir-cors/': f'http://{HOST_B}/cors/',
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
