#!/usr/bin/env python3
"""Compile the production transfer owner for this Mac and run main.swift's checks. No app build."""
import hashlib, http.server, json, os, subprocess, sys, tempfile, threading, time
from pathlib import Path

here = Path(__file__).resolve().parent
source = here.parent.parent / "ios"
# Half of the second it is given: on a busy Mac this server notices a closed request late.
LAG = 0.5
files = {"small": os.urandom(200_000), "large": os.urandom(12_000_000)}
# Sent over 24 seconds: for a request still open when the next program starts.
files["slow"] = files["large"]
lock = threading.Lock()
seen = {}


def state(name):
    return seen.setdefault(name, {"asked": 0, "refused": 0, "open": False, "busyUntil": 0})


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def answer(self, status, body, headers=()):
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        _, what, *rest = self.path.split("/")
        if what == "digest":
            return self.answer(200, hashlib.sha256(files[rest[0]]).hexdigest().encode())
        with lock:
            now = time.monotonic()
            each = state(rest[0])
            if what == "seen":
                return self.answer(200, json.dumps(each).encode())
            busy = each["open"] or now < each["busyUntil"]
            if what == "file":
                each["asked"] += 1
            if busy:
                each["refused"] += 1
            else:
                each["open"] = True
        if busy:
            return self.answer(403, b"")
        try:
            if what == "stream":
                return self.answer(200, b"")
            body = files[rest[1]]
            at = 0
            asked = self.headers.get("Range")
            if asked:
                at = int(asked.removeprefix("bytes=").split("-")[0])
            self.send_response(206 if asked else 200)
            if asked:
                self.send_header("Content-Range", f"bytes {at}-{len(body) - 1}/{len(body)}")
            self.send_header("ETag", '"one"')
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(len(body) - at))
            self.end_headers()
            for start in range(at, len(body), 100_000):
                self.wfile.write(body[start : start + 100_000])
                time.sleep(0.2 if rest[1] == "slow" else 0.02)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        finally:
            with lock:
                state(rest[0]).update(open=False, busyUntil=time.monotonic() + LAG)


# The real vault but for its last section: the Keychain itself, which a bare program may not use.
MEMORY = """
  private static var items: [String: Data] = [:]
  private static let lock = NSLock()

  private func read<Value: Decodable>(_ service: String, _ account: String) -> Read<Value> {
    Self.lock.withLock {
      guard let bytes = Self.items[service + "/" + account],
        let value = try? JSONDecoder().decode(Value.self, from: bytes)
      else { return .missing }
      return .found(value)
    }
  }
  private func write<Value: Encodable>(_ service: String, _ account: String, _ value: Value) -> Bool {
    Self.lock.withLock { Self.items[service + "/" + account] = try? JSONEncoder().encode(value) }
    return true
  }
  private func remove(_ service: String, _ account: String?) -> Bool {
    Self.lock.withLock {
      Self.items = Self.items.filter { !$0.key.hasPrefix(service + "/" + (account ?? "")) }
    }
    return true
  }
}
"""

with tempfile.TemporaryDirectory() as folder:
    out = Path(folder)
    vault = (source / "ResumeSecrets.swift").read_text()
    head, mark, _ = vault.partition("  // MARK: Keychain\n")
    assert mark, "ResumeSecrets.swift has no Keychain section"
    (out / "Vault.swift").write_text(head + MEMORY)
    app = out / "Grace.app/Contents"
    (app / "MacOS").mkdir(parents=True)
    # Its own name: the background session is this program's alone.
    (app / "Info.plist").write_text(
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key>'
        f"<string>app.mrstreamer.grace-check-{os.getpid()}</string><key>CFBundleExecutable</key>"
        "<string>grace</string><key>NSAppTransportSecurity</key><dict>"
        "<key>NSAllowsArbitraryLoads</key><true/></dict></dict></plist>"
    )
    owner = Path(sys.argv[1]) if len(sys.argv) > 1 else source / "TransferOwner.swift"
    subprocess.run(
        ["swiftc", "-swift-version", "5", "-suppress-warnings", "-o", app / "MacOS/grace",
         owner, source / "Ledger.swift", out / "Vault.swift", here / "main.swift"],
        check=True,
    )
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failed = False
    for part in ["stray", "after-stray", "rules"]:
        home = out / ("home-rules" if part == "rules" else "home-stray")
        home.mkdir(exist_ok=True)
        ran = subprocess.run(
            [app / "MacOS/grace", f"http://127.0.0.1:{server.server_port}", part],
            env={**os.environ, "CFFIXED_USER_HOME": str(home)}, timeout=90,
        )
        failed |= ran.returncode != 0
sys.exit(failed)
