# YARG Auto Charter: source

Makes YARG / Clone Hero charts (guitar, bass, drums, four difficulties) from an audio file. It runs in two
forms built from the same code:

- **Web page**: one HTML file, everything runs in the browser.
- **Windows app**: the same page in a WebView2 window, plus a small local server that saves song folders
  straight into the YARG songs folder and can split a song into parts with Demucs.

## Layout

| Path | What it is |
|---|---|
| `app/engine.js` | The charting engine: audio analysis, tempo and beat tracking, meter detection, note picking, difficulty reduction, Rock Band rules, genre presets, drum fills, sections, and the `.chart` / `song.ini` writers. Exposes `window.Charter`. |
| `app/ui.html` | The page: controls, note highway preview, note editing, tags, stems, export and the desktop-only features. Holds three placeholders that `build.py` fills. |
| `vendor/` | JSZip 3.10.1 and the fonts (Figtree, JetBrains Mono, Saira Condensed) for the offline desktop build. |
| `build.py` | Joins `app/` and `vendor/` into `dist/yarg-auto-charter.html` (web; fonts and JSZip from the internet) and `desktop/app/index.html` (desktop; everything inlined). |
| `desktop/server.go` | Local server on `127.0.0.1:47831`: serves the page, `/api/save` unpacks a song folder into the songs folder. Every API call needs the per-launch token. |
| `desktop/separate.go` | `/api/caps` and `/api/separate`: finds Demucs (`demucs`, or `py`/`python`/`python3 -m demucs`) and runs `htdemucs_6s`, reporting progress. |
| `desktop/main_windows.go` | The Windows window (github.com/jchv/go-webview2), the token injection, and the folder picker / songs-folder guess / open-in-Explorer helpers the page calls. |
| `desktop/main_other.go` | Linux/macOS development build: just the server, printing its URL and token. |
| `desktop/tools/mkres` | Writes `rsrc_windows_amd64.syso` (icon, manifest, version). The version number lives here. |
| `desktop/Read me.txt` | The user-facing read-me that ships in the zip. |
| `test/` | Browser end-to-end test and a fake Demucs for testing the split flow. |

## Build

Needs Python 3 and Go 1.22 or newer. `./build.sh` (Linux/macOS) or `build.cmd` (Windows) does all of it:

1. `python3 build.py`
2. `cd desktop/tools/mkres && go run . ../..` (icon and version resource)
3. `cd desktop && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-H windowsgui -s -w" -o "dist/YARG Auto Charter.exe" .`

Go modules are fetched straight from GitHub (`GOPROXY=direct`); `golang.org/x/sys` is pointed at its GitHub
mirror in `go.mod`. To ship, zip `YARG Auto Charter.exe` with `Read me.txt`.

To change the version, edit `appVersion` in `desktop/tools/mkres/main.go` and the first line of `Read me.txt`.

## Test

- `cd desktop && go test .` covers saving song folders (including bad zips) and the split flow with the fake Demucs.
- Browser test: start `YAC_DEMUCS=$PWD/test/fake/demucs desktop/dist/yac-dev`, then
  `TOK=<token> node test/e2e-desktop.js <URL> <song file> <empty folder>` (needs Playwright).
- The web page can be opened straight from `dist/yarg-auto-charter.html`.

## History

Built in conversations with Claude, Oct–Dec 2026. The original working folder was lost on 28 Dec 2026; this
tree was rebuilt from the published 1.5.1 app. `app/`, `vendor/` and the fonts were taken from the 1.5.1 exe
and rebuild into a byte-identical page. `server.go` and `separate.go` are the original code. `main_windows.go`,
`main_other.go`, `tools/mkres`, the build scripts and the tests were rewritten, so the window code may differ
in small ways from the original 1.5.1 exe. The benchmark tools and the reference song library used to tune
the engine were not recovered.
