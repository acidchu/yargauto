"""Builds "YARG Auto Charter Web.exe" next to this file.

Run it with a Python that has PyInstaller (see build-exe.cmd). The page is cut
out of the 1.5.1 desktop app and packed in, so the new .exe doesn't need it.
"""

import os
import sys

import PyInstaller.__main__

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [ROOT, os.path.join(ROOT, "web"), os.path.join(ROOT, "navidrome-downloader")]
import server  # noqa: E402

work = os.path.join(ROOT, "build")
os.makedirs(work, exist_ok=True)
page = os.path.join(work, "page.html")
with open(page, "w", encoding="utf-8", newline="") as f:
    f.write(server.build_page())

PyInstaller.__main__.run([
    os.path.join(ROOT, "web", "server.py"),
    "--name", "YARG Auto Charter Web",
    "--onefile", "--console", "--noconfirm", "--clean",
    "--paths", ROOT,
    "--paths", os.path.join(ROOT, "navidrome-downloader"),
    "--add-data", page + os.pathsep + ".",
    "--add-data", os.path.join(ROOT, "web", "navidrome_panel.js") + os.pathsep + ".",
    "--distpath", ROOT,
    "--workpath", work,
    "--specpath", work,
])
