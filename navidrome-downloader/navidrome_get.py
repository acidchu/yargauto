#!/usr/bin/env python3
"""Search a Navidrome (Subsonic API) library, download the original song
files, and load them into YARG Auto Charter.

Standard library only. The password is kept in memory and never written to
disk; only the server address, username and download folder are remembered.
"""

import hashlib
import json
import os
import queue
import re
import secrets
import subprocess
import sys
import threading
import tkinter as tk
import urllib.parse
import urllib.request
from tkinter import filedialog, messagebox, ttk

import charter_link

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.append(os.path.dirname(HERE))
import config  # noqa: E402
SETTINGS_PATH = os.path.join(HERE, "settings.json")
DEFAULT_FOLDER = os.path.join(HERE, "downloads")


# ------------------------------------------------------------- Subsonic API --

class Subsonic:
    def __init__(self, server, username, password):
        server = server.strip().rstrip("/")
        if "://" not in server:
            server = "https://" + server
        self.server = server
        self.username = username
        self._password = password

    def _open(self, method, **params):
        # Salted token rather than the password itself, sent in the POST body
        # so it does not end up in server or proxy URL logs.
        salt = secrets.token_hex(8)
        token = hashlib.md5((self._password + salt).encode("utf-8")).hexdigest()
        params.update(u=self.username, t=token, s=salt, v="1.16.1", c="autochart-get", f="json")
        request = urllib.request.Request(
            f"{self.server}/rest/{method}.view",
            data=urllib.parse.urlencode(params).encode("ascii"),
            headers={"User-Agent": "autochart-get/1.0"},
        )
        return urllib.request.urlopen(request, timeout=60)

    @staticmethod
    def _parse(raw):
        try:
            body = json.loads(raw)["subsonic-response"]
        except (ValueError, KeyError, TypeError):
            raise RuntimeError("That address did not answer like a Subsonic server.") from None
        if body.get("status") != "ok":
            raise RuntimeError(body.get("error", {}).get("message", "The server refused the request."))
        return body

    def _call(self, method, **params):
        with self._open(method, **params) as response:
            return self._parse(response.read())

    def ping(self):
        self._call("ping")

    def search(self, text, limit=200):
        body = self._call("search3", query=text, songCount=limit, artistCount=0, albumCount=0)
        return body.get("searchResult3", {}).get("song", [])

    def download(self, song, folder):
        """Saves the original file. Returns (path, True), or (path, False) if a
        file of that name is already there."""
        os.makedirs(folder, exist_ok=True)
        path = target_path(folder, song)
        if os.path.exists(path):
            return path, False
        partial = path + ".part"
        try:
            with self._open("download", id=song["id"]) as response:
                # Errors come back as JSON with HTTP 200, not as audio.
                if "json" in response.headers.get("Content-Type", ""):
                    self._parse(response.read())
                    raise RuntimeError("The server sent no audio.")
                expected = response.headers.get("Content-Length")
                received = 0
                with open(partial, "wb") as out:
                    while chunk := response.read(256 * 1024):
                        out.write(chunk)
                        received += len(chunk)
            if expected and received != int(expected):
                raise RuntimeError("The download was cut off. Try again.")
            os.replace(partial, path)
        finally:
            if os.path.exists(partial):
                os.remove(partial)
        return path, True


def target_path(folder, song):
    """'<Artist> - <Title> [<id>].<ext>'. The short id keeps two versions of
    the same song (album and live, say) from being mistaken for each other."""
    name = f"{song.get('artist') or 'Unknown Artist'} - {song.get('title') or 'Untitled'}"
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name)[:120].strip(" .")
    short_id = hashlib.md5(str(song["id"]).encode("utf-8")).hexdigest()[:6]
    suffix = re.sub(r"[^A-Za-z0-9]", "", song.get("suffix") or "") or "mp3"
    return os.path.join(folder, f"{name} [{short_id}].{suffix}")


# ---------------------------------------------------------------------- GUI --

def load_settings():
    try:
        with open(SETTINGS_PATH, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Get songs from Navidrome")
        self.geometry("860x560")
        saved = load_settings()

        self.server_var = tk.StringVar(value=saved.get("server", config.load()["server"]))
        self.user_var = tk.StringVar(value=saved.get("username", ""))
        self.password_var = tk.StringVar()
        self.query_var = tk.StringVar()
        self.folder_var = tk.StringVar(value=saved.get("folder", DEFAULT_FOLDER))
        self.status_var = tk.StringVar(value="Log in to start.")

        self.client = None
        self.songs = {}  # table row id -> song
        self.busy = False
        self.results = queue.Queue()  # worker threads never touch Tk directly

        self._build()
        self.after(100, self._poll)

    def _build(self):
        pad = {"padx": 8, "pady": 4}

        login = ttk.Frame(self)
        login.pack(fill="x", **pad)
        for label, var, width, mask in (("Server", self.server_var, 30, ""),
                                        ("Username", self.user_var, 16, ""),
                                        ("Password", self.password_var, 16, "*")):
            ttk.Label(login, text=label).pack(side="left", padx=(0, 4))
            entry = ttk.Entry(login, textvariable=var, width=width, show=mask)
            entry.pack(side="left", padx=(0, 10))
            entry.bind("<Return>", lambda _e: self.log_in())
        self.login_btn = ttk.Button(login, text="Log in", command=self.log_in)
        self.login_btn.pack(side="left")

        search = ttk.Frame(self)
        search.pack(fill="x", **pad)
        self.query_entry = ttk.Entry(search, textvariable=self.query_var)
        self.query_entry.pack(side="left", fill="x", expand=True, padx=(0, 8))
        self.query_entry.bind("<Return>", lambda _e: self.search())
        self.search_btn = ttk.Button(search, text="Search", command=self.search, state="disabled")
        self.search_btn.pack(side="left")

        table = ttk.Frame(self)
        table.pack(fill="both", expand=True, **pad)
        columns = (("title", "Title", 280), ("artist", "Artist", 200), ("album", "Album", 220),
                   ("length", "Length", 60), ("type", "Type", 50))
        self.table = ttk.Treeview(table, columns=[c[0] for c in columns], show="headings", selectmode="extended")
        for key, heading, width in columns:
            self.table.heading(key, text=heading)
            self.table.column(key, width=width, stretch=key in ("title", "artist", "album"))
        scroll = ttk.Scrollbar(table, orient="vertical", command=self.table.yview)
        self.table.configure(yscrollcommand=scroll.set)
        self.table.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")
        self.table.bind("<Double-1>", self._double_click)

        folder = ttk.Frame(self)
        folder.pack(fill="x", **pad)
        ttk.Label(folder, text="Save to").pack(side="left", padx=(0, 4))
        ttk.Entry(folder, textvariable=self.folder_var).pack(side="left", fill="x", expand=True, padx=(0, 8))
        ttk.Button(folder, text="Browse...", command=self._pick_folder).pack(side="left")

        actions = ttk.Frame(self)
        actions.pack(fill="x", **pad)
        self.load_btn = ttk.Button(actions, text="Load into Auto Charter", command=self.load_into_app, state="disabled")
        self.load_btn.pack(side="left")
        self.download_btn = ttk.Button(actions, text="Download selected", command=self.download, state="disabled")
        self.download_btn.pack(side="left", padx=(8, 0))
        ttk.Button(actions, text="Open folder", command=self._open_folder).pack(side="left", padx=8)
        ttk.Label(actions, textvariable=self.status_var).pack(side="left")

    # ------------------------------------------------------------ actions --

    def _run(self, work, done):
        """Runs work() off the UI thread, then done(result) back on it."""
        if self.busy:
            return
        self.busy = True
        self._refresh_buttons()

        def target():
            try:
                self.results.put((done, work()))
            except Exception as e:  # shown to the user by _poll
                self.results.put((None, e))

        threading.Thread(target=target, daemon=True).start()

    def _poll(self):
        while not self.results.empty():
            done, value = self.results.get()
            if done == "status":
                self.status_var.set(value)
                continue
            self.busy = False
            self._refresh_buttons()
            if done is None:
                self.status_var.set("Failed.")
                messagebox.showerror("Navidrome", str(value))
            else:
                done(value)
        self.after(100, self._poll)

    def _refresh_buttons(self):
        self.login_btn.configure(state="disabled" if self.busy else "normal")
        ready = "normal" if self.client and not self.busy else "disabled"
        self.search_btn.configure(state=ready)
        self.download_btn.configure(state=ready)
        self.load_btn.configure(state=ready)

    def _save_settings(self):
        data = {"server": self.server_var.get(), "username": self.user_var.get(), "folder": self.folder_var.get()}
        try:
            with open(SETTINGS_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
        except OSError:
            pass  # remembering these is only a convenience

    def log_in(self):
        if self.busy:
            return
        user, password = self.user_var.get().strip(), self.password_var.get()
        if not user or not password:
            messagebox.showerror("Navidrome", "Enter your username and password.")
            return
        client = Subsonic(self.server_var.get(), user, password)

        def done(_):
            self.client = client
            self.server_var.set(client.server)
            self._save_settings()
            self.status_var.set("Logged in. Search for a song.")
            self._refresh_buttons()
            self.query_entry.focus_set()

        self.client = None
        self.status_var.set("Logging in...")
        self._run(client.ping, done)

    def search(self):
        text = self.query_var.get().strip()
        if self.busy or not self.client or not text:
            return

        def done(songs):
            self.table.delete(*self.table.get_children())
            self.songs = {}
            for song in songs:
                minutes, seconds = divmod(int(song.get("duration", 0)), 60)
                row = self.table.insert("", "end", values=(
                    song.get("title", ""), song.get("artist", ""), song.get("album", ""),
                    f"{minutes}:{seconds:02d}", song.get("suffix", "")))
                self.songs[row] = song
            self.status_var.set(f"{len(songs)} song(s) found.")

        self.status_var.set("Searching...")
        self._run(lambda: self.client.search(text), done)

    def download(self):
        chosen = [self.songs[row] for row in self.table.selection()]
        folder = self.folder_var.get().strip()
        if self.busy or not self.client or not chosen or not folder:
            return
        client = self.client

        def work():
            saved = []
            for number, song in enumerate(chosen, 1):
                self.results.put(("status", f"Downloading {number} of {len(chosen)}: {song.get('title', '')}"))
                saved.append(client.download(song, folder))
            return saved

        def done(saved):
            self._save_settings()
            new = sum(1 for _, fresh in saved if fresh)
            self.status_var.set(f"Downloaded {new}, already had {len(saved) - new}.")
            self._show_file(saved[-1][0])

        self._run(work, done)

    def load_into_app(self):
        """Downloads one song and opens it in YARG Auto Charter."""
        chosen = [self.songs[row] for row in self.table.selection()]
        folder = self.folder_var.get().strip()
        if self.busy or not self.client or not chosen or not folder:
            return
        if len(chosen) > 1:
            messagebox.showinfo("Navidrome", "The app charts one song at a time. Select a single song.")
            return
        client, song = self.client, chosen[0]

        def work():
            self.results.put(("status", f"Downloading {song.get('title', '')}..."))
            path, _ = client.download(song, folder)
            self.results.put(("status", "Loading into Auto Charter..."))
            charter_link.load_song(path)
            return song

        def done(loaded):
            self._save_settings()
            self.status_var.set(f"Loaded {loaded.get('title', '')} into Auto Charter.")

        self._run(work, done)

    def _double_click(self, event):
        if self.table.identify_row(event.y):  # not the column headings
            self.load_into_app()

    def _pick_folder(self):
        path = filedialog.askdirectory(title="Save songs to")
        if path:
            self.folder_var.set(os.path.normpath(path))

    def _open_folder(self):
        folder = self.folder_var.get().strip()
        if folder:
            os.makedirs(folder, exist_ok=True)
            os.startfile(folder)

    def _show_file(self, path):
        """Opens Explorer with the file highlighted, ready to drag."""
        subprocess.Popen(f'explorer /select,"{os.path.normpath(path)}"')


if __name__ == "__main__":
    App().mainloop()
