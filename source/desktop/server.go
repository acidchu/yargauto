package main

// Local server shared by every platform: serves the embedded app and saves song folders to disk.
// Only reachable from this machine, and every save needs the per-launch token the window injects.

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

//go:embed app/index.html
var indexHTML []byte

//go:embed assets/icon-256.png
var iconPNG []byte

const preferredPort = 47831
const maxUpload = 1 << 30 // 1 GiB

type appServer struct {
	token string
	addr  string
	ln    net.Listener
}

func newToken() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func startServer() (*appServer, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", preferredPort))
	if err != nil {
		// another copy is probably running; any free port works (settings just won't be shared)
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
	}
	s := &appServer{token: newToken(), addr: ln.Addr().String(), ln: ln}
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/save", s.handleSave)
	mux.HandleFunc("/api/caps", s.handleCaps)
	mux.HandleFunc("/api/separate", s.handleSeparate)
	go findDemucs() // look once in the background so the first check is quick
	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write(iconPNG)
	})
	go http.Serve(ln, s.guard(mux))
	return s, nil
}

func (s *appServer) URL() string { return "http://" + s.addr + "/" }

// guard rejects requests that don't name this server as the host (blocks DNS-rebinding tricks)
func (s *appServer) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.addr {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *appServer) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(indexHTML)
}

type saveResult struct {
	Path   string `json:"path,omitempty"`
	Exists bool   `json:"exists,omitempty"`
	Error  string `json:"error,omitempty"`
}

func writeJSON(w http.ResponseWriter, code int, v saveResult) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func (s *appServer) handleSave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, saveResult{Error: "use POST"})
		return
	}
	if r.Header.Get("X-YAC-Token") != s.token {
		writeJSON(w, http.StatusForbidden, saveResult{Error: "not allowed"})
		return
	}
	dir := r.URL.Query().Get("dir")
	overwrite := r.URL.Query().Get("overwrite") == "1"
	body, err := io.ReadAll(io.LimitReader(r.Body, maxUpload+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, saveResult{Error: "couldn't read the song data"})
		return
	}
	if len(body) > maxUpload {
		writeJSON(w, http.StatusRequestEntityTooLarge, saveResult{Error: "song is too large"})
		return
	}
	path, err := saveSongZip(body, dir, overwrite)
	if errors.Is(err, errExists) {
		writeJSON(w, http.StatusConflict, saveResult{Exists: true, Path: path})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusBadRequest, saveResult{Error: err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, saveResult{Path: path})
}

var errExists = errors.New("song folder already exists")

// saveSongZip unpacks a zip holding exactly one top-level song folder into songsDir.
func saveSongZip(data []byte, songsDir string, overwrite bool) (string, error) {
	if songsDir == "" || !filepath.IsAbs(songsDir) {
		return "", errors.New("choose your YARG songs folder first")
	}
	if st, err := os.Stat(songsDir); err != nil || !st.IsDir() {
		return "", fmt.Errorf("the songs folder %q doesn't exist", songsDir)
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", errors.New("the song data was damaged")
	}
	top := ""
	type entry struct {
		rel string
		f   *zip.File
	}
	var files []entry
	for _, f := range zr.File {
		name := strings.ReplaceAll(f.Name, "\\", "/")
		if f.FileInfo().IsDir() || strings.HasSuffix(name, "/") {
			continue
		}
		parts := strings.Split(name, "/")
		if len(parts) != 2 || !validName(parts[0]) || !validName(parts[1]) {
			return "", fmt.Errorf("unexpected file in song data: %q", f.Name)
		}
		if top == "" {
			top = parts[0]
		} else if parts[0] != top {
			return "", errors.New("song data holds more than one folder")
		}
		files = append(files, entry{parts[1], f})
	}
	if top == "" || len(files) == 0 {
		return "", errors.New("song data is empty")
	}
	dest := filepath.Join(songsDir, top)
	if rel, err := filepath.Rel(songsDir, dest); err != nil || strings.HasPrefix(rel, "..") || rel == "." {
		return "", errors.New("bad song folder name")
	}
	if _, err := os.Stat(dest); err == nil && !overwrite {
		return dest, errExists
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return "", fmt.Errorf("couldn't create %q: %v", dest, err)
	}
	for _, e := range files {
		rc, err := e.f.Open()
		if err != nil {
			return "", err
		}
		out, err := os.Create(filepath.Join(dest, e.rel))
		if err != nil {
			rc.Close()
			return "", fmt.Errorf("couldn't write %s: %v", e.rel, err)
		}
		_, err = io.Copy(out, io.LimitReader(rc, maxUpload))
		rc.Close()
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return "", fmt.Errorf("couldn't write %s: %v", e.rel, err)
		}
	}
	return dest, nil
}

func validName(s string) bool {
	if s == "" || s == "." || s == ".." || len(s) > 200 {
		return false
	}
	if strings.ContainsAny(s, `<>:"/\|?*`) {
		return false
	}
	for _, r := range s {
		if r < 32 {
			return false
		}
	}
	return strings.TrimRight(s, " .") == s
}

// guessSongsDir returns a likely existing songs folder, or "".
func guessSongsDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	cands := []string{
		filepath.Join(home, "Documents", "YARG", "Songs"),
		filepath.Join(home, "Documents", "YARG Songs"),
		filepath.Join(home, "Documents", "Clone Hero", "Songs"),
		filepath.Join(home, "Documents", "Songs"),
		filepath.Join(home, "OneDrive", "Documents", "Clone Hero", "Songs"),
		filepath.Join(home, "OneDrive", "Documents", "YARG", "Songs"),
	}
	for _, c := range cands {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return c
		}
	}
	return ""
}
