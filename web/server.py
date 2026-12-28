#!/usr/bin/env python3
"""YARG Auto Charter and your Navidrome library in one web page.

The page is the Auto Charter 1.5.1 screen, read straight out of its .exe, with a
Navidrome panel added. This server does the jobs the .exe did behind that screen
(save to the songs folder, split with Demucs) and talks to Navidrome.

Run it with the project's .venv Python so Demucs is available. By default it
only listens on this PC. With --lan, phones and other computers on the same
network can use it too, after entering the access code; charts are still saved
by, and on, this PC. The Navidrome password is held in memory, never saved.
"""

import ctypes
import functools
import hashlib
import hmac
import importlib.util
import io
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FROZEN = getattr(sys, "frozen", False)  # running as the packaged .exe
HERE = os.path.dirname(os.path.abspath(__file__))
# HOME holds your files; RESOURCES holds what ships with the program
AUTOCHART = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(HERE)
RESOURCES = sys._MEIPASS if FROZEN else HERE
APP_EXE = os.path.join(AUTOCHART, "desktop-app-1.5.1", "YARG Auto Charter.exe")
sys.path.insert(0, AUTOCHART)
sys.path.insert(0, os.path.join(AUTOCHART, "navidrome-downloader"))
import config  # noqa: E402
from subsonic import Subsonic  # noqa: E402

PORT = int(os.environ.get("AUTOCHART_PORT", "8790"))
TOKEN = secrets.token_urlsafe(24)
SPLIT_MODEL = "htdemucs_6s"  # the 6-part model: adds guitar and piano
AUDIO_EXTS = {".mp3", ".ogg", ".opus", ".wav", ".flac", ".m4a"}

navidrome = None   # logged-in Subsonic client
song_cache = {}    # id -> song, from the last searches
jobs = {}          # id -> Demucs job
saved_folders = set()
LAN = "--lan" in sys.argv or (FROZEN and config.load()["phone"].lower() in ("yes", "true", "on", "1"))
SETTINGS = os.path.join(os.environ.get("AUTOCHART_DATA") or (AUTOCHART if FROZEN else HERE), "settings.json")
SOURCE = os.path.join(AUTOCHART, "source")  # the app's source; the page is built from it
# extra names this server may be called by, such as a homelab hostname
EXTRA_HOSTS = {h.strip().lower() for h in os.environ.get("AUTOCHART_HOSTS", "").split(",") if h.strip()}
IN_CONTAINER = os.path.exists("/.dockerenv")
failures = []      # times of recent wrong access codes


# ----------------------------------------------------------------- settings --

def load_settings():
    try:
        with open(SETTINGS, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def store_setting(key, value):
    settings = load_settings()
    settings[key] = value
    with open(SETTINGS, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2)


def access_code():
    return config.load()["code"].lower()


def songs_folder():
    """The folder chosen on the page, unless the one in access-code.txt has been
    edited since then: whichever was changed last wins."""
    default = config.load()["folder"]
    settings = load_settings()
    if settings.get("songs_dir") and settings.get("songs_dir_over", "") == default:
        return settings["songs_dir"]
    return default


def choose_songs_folder(path):
    store_setting("songs_dir", path)
    store_setting("songs_dir_over", config.load()["folder"])


def session_value():
    # Keyed with a long random secret so the sign-in cookie can't be worked out
    # from a short code. The code is included so changing it signs devices out.
    secret = load_settings().get("session_secret")
    if not secret:
        secret = secrets.token_hex(32)
        store_setting("session_secret", secret)
    return hmac.new(secret.encode(), access_code().encode(), hashlib.sha256).hexdigest()


def lan_addresses():
    found = set()
    try:
        found.update(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    try:
        # Linux often maps its own name to 127.0.1.1, so also ask which address
        # would be used to reach the network. Connecting UDP sends nothing.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("10.255.255.255", 1))
            found.add(probe.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in found if not a.startswith(("127.", "169.254.")))


def has_desktop():
    """False on a server with no screen: nothing to open a browser or dialog on."""
    return os.name == "nt" or sys.platform == "darwin" or bool(
        os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def can_browse():
    return has_desktop() and (FROZEN or importlib.util.find_spec("tkinter") is not None)


def open_folder(path):
    if os.name == "nt":
        os.startfile(path)
        return
    opener = shutil.which("open" if sys.platform == "darwin" else "xdg-open")
    if opener and has_desktop():
        subprocess.Popen([opener, path])


def host_allowed(host):
    """A website can point its own domain name at this PC to get at the server,
    but it can't make a browser send a bare IP address or our own name."""
    name = host.rsplit(":", 1)[0].lower()
    if name in ("localhost", "127.0.0.1"):
        return True
    if not LAN:
        return False
    computer = socket.gethostname().lower()
    if name in (computer, computer + ".local") or name in EXTRA_HOSTS:
        return True
    try:
        ipaddress.ip_address(name.strip("[]"))
        return True
    except ValueError:
        return False


LOGIN_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>YARG Auto Charter</title>
<style>body{background:#121019;color:#ece8f6;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0}
form{display:flex;flex-direction:column;gap:12px;width:min(320px,88vw)}input,button{font:inherit;padding:12px;border-radius:8px;border:1px solid #322c45}
input{background:#1a1724;color:inherit}button{background:#ffd23f;color:#1b1505;font-weight:700}</style></head><body>
<form method="post" action="/login"><h1>YARG Auto Charter</h1><label for="code">Access code (shown on the computer)</label>
<input id="code" name="code" autocomplete="off" autocapitalize="none" autofocus><button>Open</button><p>%s</p></form></body></html>"""


# --------------------------------------------------------------------- page --

def extract_page(exe):
    """The Auto Charter screen, cut out of the desktop app's .exe."""
    with open(exe, "rb") as f:
        data = f.read()
    start = data.find(b'<!doctype html><html lang="en">')
    end = data.find(b"</html>", start)
    if start < 0 or end < 0:
        raise SystemExit("Couldn't find the page inside the Auto Charter .exe.")
    return data[start:end + 7].decode("utf-8")


def build_page():
    """Built from source/ when it's there, otherwise cut out of the desktop .exe."""
    script = os.path.join(SOURCE, "build.py")
    if not os.path.exists(script):
        return extract_page(APP_EXE)
    spec = importlib.util.spec_from_file_location("yac_build", script)
    build = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build)
    jszip = build.read("vendor/jszip.min.js").rstrip("\n")
    return build.page(build.inline_fonts(), "<script>" + jszip + "</script>")


def load_page():
    if FROZEN:
        with open(os.path.join(RESOURCES, "page.html"), encoding="utf-8", newline="") as f:
            page = f.read()
    else:
        page = build_page()

    # The .exe tells its page it is the desktop app and gives it three native
    # functions. Provide the same ones, backed by this server.
    bridge = """<script>
window.__YAC__ = { desktop: true, token: %s };
(() => {
  const call = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'X-YAC-Token': window.__YAC__.token }, body: JSON.stringify(body || {}) });
    return r.json();
  };
  window.yacDefaultSongsDir = async () => '';
  window.yacPickFolder = async (current) => (await call('/api/pickfolder', { current })).path || '';
  window.yacOpenFolder = async (path) => { await call('/api/openfolder', { path }); };
})();
</script>""" % json.dumps(TOKEN)
    page = page.replace("<head>", "<head>" + bridge, 1)
    head, _, tail = page.rpartition("</body>")
    return (head + '<script src="/navidrome_panel.js"></script></body>' + tail).encode("utf-8")


# ------------------------------------------------------------------- saving --

def save_song(songs_dir, overwrite, data):
    """Unpacks the page's '<folder>/<file>' zip into the songs folder."""
    if not os.path.isdir(songs_dir):
        return 400, {"error": "That songs folder doesn't exist. Choose it again."}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        files = [i for i in archive.infolist() if not i.is_dir()]
        parts = [i.filename.split("/") for i in files]
        bad = re.compile(r'[<>:"\\|?*\x00-\x1f]')
        if not files or len({p[0] for p in parts}) != 1 or any(
                len(p) != 2 or any(x in ("", ".", "..") or bad.search(x) for x in p) for p in parts):
            return 400, {"error": "The song package had unexpected file names."}
        folder = os.path.join(songs_dir, parts[0][0])
        if os.path.exists(folder) and not overwrite:
            return 409, {"error": "exists"}
        os.makedirs(folder, exist_ok=True)
        new_names = {p[1].lower() for p in parts}
        # An older notes.mid or audio file would still be picked up by YARG, so
        # set it aside (renamed, not deleted).
        for name in os.listdir(folder):
            stale = name.lower() == "notes.mid" or os.path.splitext(name)[1].lower() in AUDIO_EXTS
            if stale and name.lower() not in new_names:
                os.replace(os.path.join(folder, name), os.path.join(folder, name + ".bak"))
        for info, (_, name) in zip(files, parts):
            with archive.open(info) as source, open(os.path.join(folder, name), "wb") as out:
                shutil.copyfileobj(source, out)
    saved_folders.add(folder)
    return 200, {"path": folder}


def pick_folder(current):
    # Tk has to run on a main thread, so the dialog gets its own process.
    command = [sys.executable] if FROZEN else [sys.executable, os.path.abspath(__file__)]
    result = subprocess.run(command + ["--pick-folder", current], capture_output=True)
    path = result.stdout.decode("utf-8").strip()
    return os.path.normpath(path) if path else ""


def show_folder_dialog(current):
    import tkinter
    from tkinter import filedialog

    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    path = filedialog.askdirectory(parent=root, initialdir=current or None,
                                   title="Choose your YARG songs folder")
    sys.stdout.buffer.write(path.encode("utf-8"))


def outside_programs():
    """PyInstaller points Windows' DLL search at its own files, and programs we
    start would inherit that. Undo it before running another Python."""
    if FROZEN and os.name == "nt":
        ctypes.windll.kernel32.SetDllDirectoryW(None)


@functools.lru_cache(maxsize=None)
def demucs_python():
    """A Python that has Demucs, or None. The .exe doesn't carry Demucs, so it
    looks for the project's .venv and then for Python installed on this PC."""
    if not FROZEN:
        return sys.executable if importlib.util.find_spec("demucs") else None
    outside_programs()
    venv = os.path.join("python-project", ".venv", "Scripts", "python.exe") if os.name == "nt" \
        else os.path.join(".venv-linux", "bin", "python")
    candidates = [[os.path.join(AUTOCHART, venv)], [os.path.join(os.path.dirname(AUTOCHART), venv)],
                  ["python"], ["py", "-3"]]
    probe = ("import importlib.util, sys; "
             "print(sys.executable) if importlib.util.find_spec('demucs') else sys.exit(1)")
    for command in candidates:
        try:
            result = subprocess.run(command + ["-c", probe], capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if result.returncode == 0:
            return result.stdout.strip()
    return None


# ------------------------------------------------------------------- Demucs --

class SplitJob:
    def __init__(self, wav):
        self.folder = tempfile.mkdtemp(prefix="yac-split-")
        self.progress, self.done, self.error = 0.0, False, ""
        source = os.path.join(self.folder, "input.wav")
        with open(source, "wb") as f:
            f.write(wav)
        python = demucs_python()
        if not python:
            raise RuntimeError("Demucs isn't installed on this computer.")
        outside_programs()
        self.process = subprocess.Popen(
            [python, "-m", "demucs", "-n", SPLIT_MODEL, "--mp3", "--mp3-bitrate", "256",
             "-o", self.folder, source],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        threading.Thread(target=self._watch, daemon=True).start()

    def _watch(self):
        tail = b""
        while chunk := self.process.stderr.read1(4096):
            tail = (tail + chunk)[-3000:]
            found = re.findall(rb"(\d+)%\|", tail)
            if found:
                self.progress = int(found[-1]) / 100
        if self.process.wait() != 0:
            lines = tail.decode("utf-8", "replace").strip().splitlines()
            self.error = "Demucs failed: " + (lines[-1][-300:] if lines else "no message")
        self.done = True

    def state(self):
        return {"progress": self.progress, "done": self.done, "error": self.error}

    def zip(self):
        stems = os.path.join(self.folder, SPLIT_MODEL, "input")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
            for name in sorted(os.listdir(stems)):
                archive.write(os.path.join(stems, name), name)
        return buffer.getvalue()

    def discard(self):
        if self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=30)
        shutil.rmtree(self.folder, ignore_errors=True)


# ----------------------------------------------------------------------- web --

class Handler(BaseHTTPRequestHandler):
    timeout = 300

    def is_local(self):
        """True for a browser on this PC itself."""
        host = self.headers.get("Host", "").rsplit(":", 1)[0].lower()
        return self.client_address[0] == "127.0.0.1" and host in ("localhost", "127.0.0.1")

    def signed_in(self):
        if self.is_local():
            return True
        cookies = dict(c.strip().split("=", 1) for c in self.headers.get("Cookie", "").split(";") if "=" in c)
        return hmac.compare_digest(cookies.get("yac", "").encode(), session_value().encode())

    def log_in(self, body):
        now = time.time()
        failures[:] = [t for t in failures if now - t < 60]
        if len(failures) >= 10:
            return self.reply(429, (LOGIN_PAGE % "Too many tries. Wait a minute.").encode(), "text/html; charset=utf-8")
        code = dict(urllib.parse.parse_qsl(body.decode("utf-8", "replace"))).get("code", "").strip().lower()
        if not hmac.compare_digest(code.encode(), access_code().encode()):
            failures.append(now)
            return self.reply(403, (LOGIN_PAGE % "That code isn't right.").encode(), "text/html; charset=utf-8")
        cookie = f"yac={session_value()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000"
        self.reply(303, b"", "text/plain", [("Location", "/"), ("Set-Cookie", cookie)])

    def log_message(self, *args):
        pass

    def reply(self, status, body, kind="application/json", headers=()):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    def route(self, method):
        url = urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        try:
            if not host_allowed(self.headers.get("Host", "")):
                return self.reply(403, {"error": "forbidden"})
            length = int(self.headers.get("Content-Length") or 0)
            signed_in = self.signed_in()
            if length > (1 << 30 if signed_in else 4096):
                return self.reply(413, {"error": "too large"})
            body = self.rfile.read(length)
            if method == "POST" and url.path == "/login":
                return self.log_in(body)
            if not signed_in:
                if method == "GET" and url.path == "/":
                    return self.reply(200, (LOGIN_PAGE % "").encode(), "text/html; charset=utf-8")
                return self.reply(403, {"error": "Reload the page."})
            if method == "GET" and url.path == "/":
                return self.reply(200, load_page(), "text/html; charset=utf-8")
            if method == "GET" and url.path == "/navidrome_panel.js":
                with open(os.path.join(RESOURCES, "navidrome_panel.js"), "rb") as f:
                    return self.reply(200, f.read(), "text/javascript; charset=utf-8")
            if not url.path.startswith("/api/"):
                return self.reply(404, {"error": "not found"})
            if not secrets.compare_digest(self.headers.get("X-YAC-Token", ""), TOKEN):
                return self.reply(403, {"error": "Reload the page."})
            self.api(method, url.path, query, body)
        except (ConnectionError, BrokenPipeError):
            pass
        except Exception as e:  # shown in the page's status line
            self.reply(500, {"error": str(e)})

    def api(self, method, path, query, body):
        global navidrome
        data = json.loads(body) if body[:1] == b"{" else {}

        if path == "/api/caps":
            return self.reply(200, {"demucs": demucs_python() is not None})
        if path == "/api/save" and method == "POST":
            return self.reply(*save_song(query.get("dir", ""), query.get("overwrite") == "1", body))
        if path == "/api/info":
            local = self.is_local()
            phone = [f"http://{a}:{self.server.server_port}" for a in lan_addresses()] if LAN and local else []
            return self.reply(200, {"local": local, "lan": LAN, "addresses": phone,
                                    "browse": local and can_browse(),
                                    "code": access_code() if LAN and local else ""})
        if path == "/api/location":
            if method == "POST":
                choose_songs_folder(data.get("path", ""))
            return self.reply(200, {"path": songs_folder()})
        # these two open windows on this PC, so they're only for a browser on it
        if path in ("/api/pickfolder", "/api/openfolder") and not self.is_local():
            return self.reply(403, {"error": "Only available on the computer itself."})
        if path == "/api/pickfolder":
            return self.reply(200, {"path": pick_folder(data.get("current", ""))})
        if path == "/api/openfolder":
            if data.get("path") in saved_folders:
                open_folder(data["path"])
            return self.reply(200, {})

        if path == "/api/separate":
            if method == "POST":
                if any(not j.done for j in jobs.values()):
                    return self.reply(409, {"error": "Another song is still being split."})
                key = secrets.token_hex(8)
                jobs[key] = SplitJob(body)
                return self.reply(200, {"id": key, **jobs[key].state()})
            job = jobs.get(query.get("id"))
            if not job:
                return self.reply(404, {"error": "no such job"})
            if method == "DELETE":
                jobs.pop(query["id"]).discard()
                return self.reply(200, {})
            if query.get("get") == "zip":
                packed = job.zip()
                jobs.pop(query["id"]).discard()
                return self.reply(200, packed, "application/zip")
            return self.reply(200, job.state())

        if path == "/api/navi/status":
            return self.reply(200, {
                "server": navidrome.server if navidrome else config.load()["server"],
                "user": navidrome.username if navidrome else "",
            })
        if path == "/api/navi/login" and method == "POST":
            client = Subsonic(data.get("server") or config.load()["server"], data.get("user", ""), data.get("password", ""))
            client.ping()
            navidrome = client
            return self.reply(200, {"server": client.server, "user": client.username})
        if not navidrome:
            return self.reply(401, {"error": "Log in to Navidrome first."})
        if path == "/api/navi/search":
            songs = navidrome.search(data.get("query", ""), limit=100)
            song_cache.update({s["id"]: s for s in songs})
            return self.reply(200, {"songs": songs})
        if path == "/api/navi/song":
            song = song_cache.get(query.get("id"))
            if not song:
                return self.reply(404, {"error": "Search for that song again."})
            with tempfile.TemporaryDirectory(prefix="yac-song-") as folder:
                file_path, _ = navidrome.download(song, folder)
                with open(file_path, "rb") as f:
                    audio = f.read()
            # drop the " [id]" tag the downloader adds; the page reads this name
            name = re.sub(r" \[[0-9a-f]{6}\](?=\.\w+$)", "", os.path.basename(file_path))
            return self.reply(200, audio, "application/octet-stream",
                              [("X-File-Name", urllib.parse.quote(name))])
        self.reply(404, {"error": "not found"})


class Server(ThreadingHTTPServer):
    # On Windows, reuse would let two copies share the port. Elsewhere it is what
    # lets the server restart without waiting for old connections to expire.
    allow_reuse_address = os.name != "nt"


def already_running():
    with socket.socket() as probe:
        probe.settimeout(1)
        return probe.connect_ex(("127.0.0.1", PORT)) == 0


def main():
    if sys.argv[1:2] == ["--pick-folder"]:
        return show_folder_dialog(sys.argv[2] if len(sys.argv) > 2 else "")
    address = f"http://127.0.0.1:{PORT}/"
    # Windows can let a 0.0.0.0 server start beside a 127.0.0.1 one, so ask first.
    if already_running():
        if LAN:
            print("It is already running. Close the other copy first, then start this again.")
            if os.name == "nt" and sys.stdin and sys.stdin.isatty():
                input("Press Enter.")
        elif has_desktop():
            webbrowser.open(address)
        return
    server = Server(("0.0.0.0" if LAN else "127.0.0.1", PORT), Handler)
    config.load()  # creates access-code.txt on first run
    load_page()  # fail now, with a message, if the .exe is missing
    print(f"YARG Auto Charter is at {address}")
    if LAN:
        print("\nOn your phone (same Wi-Fi), open one of:")
        for ip in ["<this machine's address>"] if IN_CONTAINER else lan_addresses():
            print(f"    http://{ip}:{PORT}")
        print(f"Access code: {access_code()}")
    print("\nClose this window to stop it.")
    if "--no-browser" not in sys.argv and has_desktop():
        webbrowser.open(address)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for job in list(jobs.values()):
            job.discard()


if __name__ == "__main__":
    main()
