"""Loads a song into YARG Auto Charter 1.5.1, without needing its source.

The app's window is a WebView2 page with a hidden file input (#file). We start
the app with WebView2's debugging port open and give that input the file, which
is the same as picking it with the app's own "choose a song" button.

The port only listens on this PC, but any program running here could use it to
control the app while the app is open. Standard library only.
"""

import base64
import json
import os
import socket
import struct
import subprocess
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
AUTOCHART = os.path.dirname(HERE)
APP_EXE = os.path.join(AUTOCHART, "desktop-app-1.5.1", "YARG Auto Charter.exe")
VENV_SCRIPTS = os.path.join(AUTOCHART, "python-project", ".venv", "Scripts")
PORT = 9347
TITLE = "YARG Auto Charter"


class DevTools:
    """Just enough of a WebSocket client to talk to the DevTools protocol."""

    def __init__(self, url):
        parts = urllib.parse.urlsplit(url)
        self.sock = socket.create_connection((parts.hostname, parts.port), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.sock.sendall((
            f"GET {parts.path} HTTP/1.1\r\nHost: {parts.netloc}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii"))
        self.file = self.sock.makefile("rb")
        if b" 101 " not in self.file.readline():
            raise RuntimeError("The app refused the connection.")
        while self.file.readline() not in (b"\r\n", b""):
            pass
        self.next_id = 0

    def close(self):
        self.file.close()
        self.sock.close()

    def _read(self, count):
        data = self.file.read(count)
        if len(data) != count:
            raise RuntimeError("Lost the connection to the app.")
        return data

    def _send(self, opcode, payload):
        size = len(payload)
        if size < 126:
            header = struct.pack("!BB", 0x80 | opcode, 0x80 | size)
        elif size < 65536:
            header = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, size)
        else:
            header = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, size)
        mask = os.urandom(4)  # clients must mask what they send
        self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def _receive(self):
        message = b""
        while True:
            first, second = self._read(2)
            size = second & 0x7F
            if size == 126:
                size = struct.unpack("!H", self._read(2))[0]
            elif size == 127:
                size = struct.unpack("!Q", self._read(8))[0]
            payload = self._read(size)
            opcode = first & 0x0F
            if opcode == 8:
                raise RuntimeError("The app closed the connection.")
            if opcode == 9:
                self._send(10, payload)
                continue
            if opcode == 10:
                continue
            message += payload
            if first & 0x80:
                return json.loads(message.decode("utf-8"))

    def call(self, method, **params):
        self.next_id += 1
        self._send(1, json.dumps({"id": self.next_id, "method": method, "params": params}).encode("utf-8"))
        while True:
            reply = self._receive()
            if reply.get("id") == self.next_id:
                if "error" in reply:
                    raise RuntimeError(reply["error"].get("message", "The app rejected a request."))
                return reply.get("result", {})

    def evaluate(self, expression):
        return self.call("Runtime.evaluate", expression=expression, returnByValue=True)["result"].get("value")


def find_page(port=PORT):
    """WebSocket address of the running app's page, or None."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
            targets = json.load(response)
    except (OSError, ValueError):
        return None
    for target in targets:
        if target.get("type") == "page" and target.get("title", "").startswith(TITLE):
            return target.get("webSocketDebuggerUrl")
    return None


def app_is_running():
    out = subprocess.run(
        ["tasklist", "/FI", f"IMAGENAME eq {os.path.basename(APP_EXE)}", "/NH", "/FO", "CSV"],
        capture_output=True, text=True, errors="replace", creationflags=subprocess.CREATE_NO_WINDOW,
    ).stdout
    return os.path.basename(APP_EXE).lower() in out.lower()


def start_app(port=PORT, timeout=40):
    """Returns the page address, starting the app if it isn't already open."""
    page = find_page(port)
    if page:
        return page
    if app_is_running():
        raise RuntimeError(
            "YARG Auto Charter is open, but it wasn't started from here, so songs can't be sent to it.\n\n"
            "Save any chart you're working on, close the app, then try again."
        )
    env = dict(os.environ)
    env["PATH"] = VENV_SCRIPTS + os.pathsep + env.get("PATH", "")  # so the app finds Demucs
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={port}"
    subprocess.Popen([APP_EXE], env=env, cwd=os.path.dirname(APP_EXE))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        page = find_page(port)
        if page:
            return page
        time.sleep(0.5)
    raise RuntimeError("YARG Auto Charter started, but didn't become reachable.")


# The page is free to take a song once its progress box is hidden and it has
# written a status line (it builds a demo loop first).
_IDLE = ("!!document.getElementById('file') && document.getElementById('busy').hidden"
         " && document.getElementById('status').textContent !== ''")


def _wait_until_idle(devtools, timeout, message):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if devtools.evaluate(_IDLE):
            return
        time.sleep(0.5)
    raise RuntimeError(message)


def load_song(path, port=PORT):
    """Loads one audio file into the app. Returns the app's status line."""
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise RuntimeError(f"File not found: {path}")
    devtools = DevTools(start_app(port))
    try:
        _wait_until_idle(devtools, 90, "The app is still busy. Try again when it has finished.")
        root = devtools.call("DOM.getDocument")["root"]["nodeId"]
        node = devtools.call("DOM.querySelector", nodeId=root, selector="#file")["nodeId"]
        # Clear the status so the next one we see belongs to this song.
        devtools.evaluate("document.getElementById('status').textContent = ''")
        devtools.call("DOM.setFileInputFiles", nodeId=node, files=[path])
        _wait_until_idle(devtools, 600, "The app is taking a long time. Check its window.")
        if devtools.evaluate("document.getElementById('status').classList.contains('err')"):
            raise RuntimeError(devtools.evaluate("document.getElementById('status').textContent"))
        devtools.call("Page.bringToFront")
        return devtools.evaluate("document.getElementById('status').textContent")
    finally:
        devtools.close()
