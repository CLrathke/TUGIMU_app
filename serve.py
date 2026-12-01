#!/usr/bin/env python3
"""
TUG-IMU · servidor local

Sensores de movimento só funcionam em "contexto seguro" (HTTPS ou localhost).
Este script sobe o app em HTTPS com um certificado autoassinado (aviso de
segurança no navegador, aceito uma vez) e mostra o endereço para abrir no
celular na mesma rede Wi-Fi.

Uso:
    python serve.py              # HTTPS na porta 8443
    python serve.py --port 9443
    python serve.py --http       # HTTP puro (SENSORES NÃO FUNCIONAM)

Requer OpenSSL no PATH (ou no Git para Windows). Se não achar, cai para HTTP.
"""
import argparse
import http.server
import os
import shutil
import socket
import ssl
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
CERT_DIR = os.path.join(ROOT, ".cert")


def find_openssl():
    candidates = [
        shutil.which("openssl"),
        r"C:\Program Files\Git\usr\bin\openssl.exe",
        r"C:\Program Files\OpenSSL-Win64\bin\openssl.exe",
        "/usr/bin/openssl",
        "/opt/homebrew/bin/openssl",
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    return None


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and not ip.startswith("169.254."):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


def ensure_cert(openssl):
    os.makedirs(CERT_DIR, exist_ok=True)
    cert = os.path.join(CERT_DIR, "cert.pem")
    key = os.path.join(CERT_DIR, "key.pem")
    if os.path.exists(cert) and os.path.exists(key):
        age_days = (time.time() - os.path.getmtime(cert)) / 86400
        if age_days < 800:
            return cert, key
    ips = lan_ips()
    san = ["DNS:localhost", "IP:127.0.0.1"] + ["IP:" + ip for ip in ips]
    cmd = [
        openssl,
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-nodes",
        "-days",
        "825",
        "-keyout",
        key,
        "-out",
        cert,
        "-subj",
        "/CN=TUG-IMU Local",
        "-addext",
        "subjectAltName=" + ",".join(san),
    ]
    print("· gerando certificado autoassinado para:", ", ".join(san))
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cert, key


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webmanifest": "application/manifest+json",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".svg": "image/svg+xml",
        ".json": "application/json",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # evita cache teimoso durante o desenvolvimento
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("  %s\n" % (fmt % args))


def main():
    ap = argparse.ArgumentParser(description="Serve o TUG-IMU localmente")
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--http", action="store_true", help="servir em HTTP puro (sensores não funcionam)")
    args = ap.parse_args()

    use_tls = not args.http
    cert = key = None
    if use_tls:
        openssl = find_openssl()
        if not openssl:
            print("! OpenSSL não encontrado — servindo em HTTP.")
            print("  Sensores de movimento NÃO funcionam em HTTP (exceto localhost).")
            use_tls = False
        else:
            try:
                cert, key = ensure_cert(openssl)
            except Exception as e:  # noqa: BLE001
                print("! Falha ao gerar certificado:", e)
                print("  Servindo em HTTP (sensores bloqueados no celular).")
                use_tls = False

    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    scheme = "http"
    if use_tls:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        scheme = "https"

    ips = lan_ips()
    print()
    print("  TUG-IMU · prova de conceito")
    print("  ---------------------------------------------")
    print("  Local:    %s://localhost:%d" % (scheme, args.port))
    for ip in ips:
        print("  Celular:  %s://%s:%d" % (scheme, ip, args.port))
    print("  ---------------------------------------------")
    if scheme == "https":
        print("  O certificado é autoassinado: o navegador vai avisar.")
        print("  No Chrome/Android: 'Avançado' -> 'Prosseguir para ...'")
        print("  No Safari/iOS: 'Mostrar detalhes' -> 'Visitar site'")
    else:
        print("  ATENÇÃO: em HTTP os sensores ficam bloqueados no celular.")
        print("  Use HTTPS (sem --http) ou um túnel (cloudflared/ngrok).")
    print("  Rede Wi-Fi precisa ser a mesma. Libere a porta no firewall se pedir.")
    print("  Ctrl+C para parar.")
    print()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  encerrado.")
        httpd.server_close()


if __name__ == "__main__":
    main()
