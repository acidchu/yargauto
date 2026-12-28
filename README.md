# YARG Auto Charter with Navidrome

Turns a song into a YARG song folder. Search your Navidrome library in the same
web page, load a song, and save the chart to your songs folder.

## Setup (Windows, Python 3.11)

```powershell
py -3.11 -m venv python-project\.venv
python-project\.venv\Scripts\python.exe -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
python-project\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

`ffmpeg` needs to be on PATH for some audio formats in the Python version.

## Run

| Launcher | What it does |
|---|---|
| `start-web.cmd` | The web page at http://127.0.0.1:8790, this computer only |
| `start-web-phone.cmd` | The same, also open to phones on your network |
| `start-autocharter.cmd` | The original desktop app |
| `get-songs-from-navidrome.cmd` | Older separate downloader window |

## Settings

`access-code.txt` is created on first run. Edit it and save; no restart needed.

```ini
code=1916
server=https://navidrome.example.com
folder=D:\YARG\songs
```

| Setting | What it is |
|---|---|
| `code` | Access code phones have to enter in phone mode |
| `server` | Your Navidrome address |
| `folder` | Where charts are saved. Choosing a folder on the page overrides it until you edit this line again |

The connection is plain `http`, so keep phone mode to your home network.

## What's in here

- `web/` - the server and the Navidrome panel. The page itself is read out of the
  desktop app's `.exe`.
- `desktop-app-1.5.1/` - the desktop app. Its source is not in this repository.
- `python-project/` - the earlier Python version (`v1.py`, `gui.py`).
- `navidrome-downloader/` - Subsonic API client and the older downloader window.
