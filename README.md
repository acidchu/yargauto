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
| `YARG Auto Charter Web.exe` | The web page as a program; build it with `build-exe.cmd` |
| `start-web.cmd` | The web page at http://127.0.0.1:8790, this computer only |
| `start-web-phone.cmd` | The same, also open to phones on your network |
| `start-autocharter.cmd` | The original desktop app |
| `get-songs-from-navidrome.cmd` | Older separate downloader window |

The `.exe` does not include Demucs. **Split into parts** uses the project's
`.venv`, or another Python on the computer that has Demucs installed.

## Linux

Needs Python 3.10 or newer. Nothing else is required to run it:

```sh
./run.sh --lan       # open http://<this machine>:8790 and enter the access code
```

For **Split into parts**, run `./run.sh --install` once first (large download).

On a server without a screen, always use `--lan`, and type the save folder on the page.

### Docker

```sh
SONGS_DIR=/path/to/yarg/songs docker compose up -d --build
```

Settings are in `./data/access-code.txt`. To reach it by a hostname rather than an
IP address, also set `AUTOCHART_HOSTS=yourserver`.

## Settings

`access-code.txt` is created on first run. Edit it and save; no restart needed.

```ini
code=1916
server=https://navidrome.example.com
folder=D:\YARG\songs
phone=no
```

| Setting | What it is |
|---|---|
| `code` | Access code phones have to enter in phone mode |
| `server` | Your Navidrome address |
| `folder` | Where charts are saved. Choosing a folder on the page overrides it until you edit this line again |
| `phone` | `yes` makes the `.exe` serve phones too. The launchers ignore it |

The connection is plain `http`, so keep phone mode to your home network.

## What's in here

- `source/` - the app's source. The web page is built from `source/app` and `source/vendor`.
- `web/` - the server and the Navidrome panel.
- `desktop-app-1.5.1/` - the built desktop app.
- `python-project/` - the earlier Python version (`v1.py`, `gui.py`).
- `navidrome-downloader/` - Subsonic API client and the older downloader window.
