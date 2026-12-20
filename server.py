"""
本地啟動伺服器（提供靜態網頁服務及澳門交通事務局 DSAT API 代理備援）
用法：python server.py
預設網址：http://localhost:8080
"""

import http.server
import socketserver
import urllib.request
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
DSAT_APPCODE = "09d43a591fba407fb862412970667de4"
ENDPOINTS = {
    "/api/realtime": "https://dsat.apigateway.data.gov.mo/car_park_maintance",
    "/api/detail": "https://dsat.apigateway.data.gov.mo/car_park_detail",
}


class CarParkHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ENDPOINTS:
            try:
                req = urllib.request.Request(
                    ENDPOINTS[path],
                    headers={"Authorization": f"APPCODE {DSAT_APPCODE}"},
                )
                with urllib.request.urlopen(req, timeout=12) as resp:
                    body = resp.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/xml; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                msg = str(exc).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.end_headers()
                self.wfile.write(msg)
            return
        return super().do_GET()


class ThreadedTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    with ThreadedTCPServer(("0.0.0.0", PORT), CarParkHandler) as httpd:
        print(f"Serving Macao Car Park Map at http://localhost:{PORT}")
        httpd.serve_forever()
