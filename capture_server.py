#!/usr/bin/env python3
"""Servidor local para o TUG-IMU.

Serve os arquivos do projeto em HTTP e aceita POST /capture, gravando as
amostras enviadas pelo celular em captures/*.json.

Uso:
    python capture_server.py [porta]      (padrão: 8000, escuta só em 127.0.0.1)

Com o celular no cabo USB:
    adb reverse tcp:8000 tcp:8000
    -> abra http://localhost:8000/capture.html no Chrome do celular
"""
import json
import os
import sys
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
CAPDIR = os.path.join(ROOT, "captures")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_POST(self):
        if self.path.rstrip("/") != "/capture":
            self.send_error(404, "not found")
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b""
            data = json.loads(raw.decode("utf-8"))
            os.makedirs(CAPDIR, exist_ok=True)
            name = data.get("name") or time.strftime("cap_%Y%m%d_%H%M%S")
            safe = "".join(c for c in str(name) if c.isalnum() or c in "_-")[:60]
            if not safe:
                safe = time.strftime("cap_%Y%m%d_%H%M%S")
            path = os.path.join(CAPDIR, safe + ".json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f)
            count = len(data.get("samples") or [])
            print("CAPTURA salva: %s | %d amostras | %.1f s" % (
                path, count, (count / (data.get("hz") or 100))), flush=True)
            body = json.dumps({"ok": True, "file": os.path.basename(path)}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as e:  # noqa: BLE001
            try:
                self.send_error(500, str(e))
            except Exception:
                pass
            print("ERRO /capture:", e, flush=True)

    def log_message(self, fmt, *args):
        if "/capture" in (self.path or ""):
            return
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    host = sys.argv[2] if len(sys.argv) > 2 else "0.0.0.0"
    os.makedirs(CAPDIR, exist_ok=True)
    srv = ThreadingHTTPServer((host, port), Handler)
    print("TUG-IMU capture server")
    print("  http://%s:%d/  (local)" % (host, port))
    if host == "0.0.0.0":
        try:
            import socket
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            s.close()
            print("  http://%s:%d/  (celular na mesma Wi-Fi)" % (ip, port))
        except Exception:
            pass
    print("  capturas -> %s" % CAPDIR)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
