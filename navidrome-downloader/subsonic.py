"""Small Subsonic (Navidrome) client: log in, search, download. Standard library only."""

import hashlib
import json
import os
import re
import secrets
import urllib.parse
import urllib.request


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
