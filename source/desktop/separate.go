package main

// Splitting a song into parts with Demucs (https://github.com/adefossez/demucs), when it is installed.
// The app doesn't ship Demucs (it needs Python and PyTorch, over a gigabyte); it looks for it and uses it.
// One job runs at a time. The browser posts a WAV, polls for progress, then fetches a zip of the parts.

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const demucsModel = "htdemucs_6s" // drums, bass, guitar, piano, vocals, other

type runner struct {
	exe  string
	pre  []string
	desc string
}

var (
	demucsOnce sync.Once
	demucsRun  *runner
)

// findDemucs looks for a `demucs` command, then for the demucs module under the usual Python launchers.
// YAC_DEMUCS overrides it (a path to any program that takes demucs' arguments), which the tests use.
func findDemucs() *runner {
	demucsOnce.Do(func() {
		if p := os.Getenv("YAC_DEMUCS"); p != "" {
			demucsRun = &runner{exe: p, desc: p}
			return
		}
		if p, err := exec.LookPath("demucs"); err == nil {
			demucsRun = &runner{exe: p, desc: "demucs"}
			return
		}
		for _, py := range []string{"py", "python", "python3"} {
			p, err := exec.LookPath(py)
			if err != nil {
				continue
			}
			c := exec.Command(p, "-c", "import demucs")
			hideWindow(c)
			if c.Run() == nil {
				demucsRun = &runner{exe: p, pre: []string{"-m", "demucs"}, desc: py + " -m demucs"}
				return
			}
		}
	})
	return demucsRun
}

type sepJob struct {
	mu       sync.Mutex
	id       string
	dir      string
	progress float64
	done     bool
	err      string
	zip      []byte
	cmd      *exec.Cmd
	log      []string
}

var (
	jobMu  sync.Mutex
	curJob *sepJob
)

var pctRe = regexp.MustCompile(`(\d{1,3})%\|`)

func (j *sepJob) snapshot() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	return map[string]any{"id": j.id, "progress": j.progress, "done": j.done, "error": j.err}
}

func (s *appServer) authed(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("X-YAC-Token") != s.token {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		w.Write([]byte(`{"error":"not allowed"}`))
		return false
	}
	return true
}

func sendJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

// GET /api/caps -> {"demucs": true, "how": "demucs"}
func (s *appServer) handleCaps(w http.ResponseWriter, r *http.Request) {
	if !s.authed(w, r) {
		return
	}
	d := findDemucs()
	out := map[string]any{"demucs": d != nil}
	if d != nil {
		out["how"] = d.desc
	}
	sendJSON(w, http.StatusOK, out)
}

// POST /api/separate (body: WAV) starts a job; GET /api/separate?id= reports it;
// GET /api/separate?id=&get=zip fetches the parts; DELETE /api/separate?id= stops it.
func (s *appServer) handleSeparate(w http.ResponseWriter, r *http.Request) {
	if !s.authed(w, r) {
		return
	}
	switch r.Method {
	case http.MethodPost:
		d := findDemucs()
		if d == nil {
			sendJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Demucs isn't installed"})
			return
		}
		jobMu.Lock()
		if curJob != nil && !curJob.snapshot()["done"].(bool) {
			jobMu.Unlock()
			sendJSON(w, http.StatusConflict, map[string]string{"error": "already splitting a song"})
			return
		}
		jobMu.Unlock()
		body, err := io.ReadAll(io.LimitReader(r.Body, maxUpload+1))
		if err != nil || len(body) > maxUpload || len(body) < 44 {
			sendJSON(w, http.StatusBadRequest, map[string]string{"error": "couldn't read the audio"})
			return
		}
		dir, err := os.MkdirTemp("", "yac-split-")
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		in := filepath.Join(dir, "song.wav")
		if err := os.WriteFile(in, body, 0o644); err != nil {
			os.RemoveAll(dir)
			sendJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		j := &sepJob{id: newToken()[:12], dir: dir}
		jobMu.Lock()
		if old := curJob; old != nil {
			os.RemoveAll(old.dir)
		}
		curJob = j
		jobMu.Unlock()
		go j.run(d, in)
		sendJSON(w, http.StatusOK, j.snapshot())
	case http.MethodGet, http.MethodDelete:
		jobMu.Lock()
		j := curJob
		jobMu.Unlock()
		if j == nil || j.id != r.URL.Query().Get("id") {
			sendJSON(w, http.StatusNotFound, map[string]string{"error": "no such job"})
			return
		}
		if r.Method == http.MethodDelete {
			j.stop()
			sendJSON(w, http.StatusOK, j.snapshot())
			return
		}
		if r.URL.Query().Get("get") == "zip" {
			j.mu.Lock()
			z := j.zip
			j.mu.Unlock()
			if z == nil {
				sendJSON(w, http.StatusConflict, map[string]string{"error": "not finished"})
				return
			}
			w.Header().Set("Content-Type", "application/zip")
			w.Write(z)
			return
		}
		sendJSON(w, http.StatusOK, j.snapshot())
	default:
		sendJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "bad method"})
	}
}

func (j *sepJob) fail(msg string) {
	j.mu.Lock()
	if !j.done {
		j.err, j.done = msg, true
	}
	j.mu.Unlock()
}

func (j *sepJob) stop() {
	j.mu.Lock()
	c := j.cmd
	j.mu.Unlock()
	if c != nil && c.Process != nil {
		c.Process.Kill()
	}
	j.fail("stopped")
}

func (j *sepJob) run(d *runner, in string) {
	defer os.RemoveAll(j.dir)
	out := filepath.Join(j.dir, "out")
	args := append(append([]string{}, d.pre...), "-n", demucsModel, "--mp3", "-o", out, in)
	c := exec.Command(d.exe, args...)
	hideWindow(c)
	pr, pw := io.Pipe()
	c.Stdout, c.Stderr = pw, pw
	j.mu.Lock()
	j.cmd = c
	stopped := j.done
	j.mu.Unlock()
	if stopped {
		return
	}
	if err := c.Start(); err != nil {
		j.fail("couldn't start Demucs: " + err.Error())
		return
	}
	go func() {
		// tqdm redraws with \r, so split on both line endings
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 64*1024), 1<<20)
		sc.Split(func(data []byte, atEOF bool) (int, []byte, error) {
			if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
				return i + 1, data[:i], nil
			}
			if atEOF && len(data) > 0 {
				return len(data), data, nil
			}
			return 0, nil, nil
		})
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			j.mu.Lock()
			if m := pctRe.FindStringSubmatch(line); m != nil {
				if p, err := strconv.Atoi(m[1]); err == nil && p <= 100 {
					j.progress = float64(p) / 100
				}
			} else {
				j.log = append(j.log, line)
				if len(j.log) > 20 {
					j.log = j.log[1:]
				}
			}
			j.mu.Unlock()
		}
		io.Copy(io.Discard, pr)
	}()
	err := c.Wait()
	pw.Close()
	time.Sleep(50 * time.Millisecond)
	if err != nil {
		j.mu.Lock()
		tail := strings.Join(j.log[max(0, len(j.log)-3):], " / ")
		j.mu.Unlock()
		j.fail("Demucs stopped with an error: " + err.Error() + ifs(tail != "", ": "+tail))
		return
	}
	z, err := zipParts(filepath.Join(out, demucsModel))
	if err != nil {
		j.fail(err.Error())
		return
	}
	j.mu.Lock()
	j.zip, j.progress, j.done = z, 1, true
	j.mu.Unlock()
}

func ifs(c bool, s string) string {
	if c {
		return s
	}
	return ""
}

// zipParts packs the part files Demucs wrote (out/<model>/<track>/<part>.mp3) into a flat zip.
func zipParts(root string) ([]byte, error) {
	var files []string
	filepath.WalkDir(root, func(p string, e os.DirEntry, err error) error {
		if err == nil && !e.IsDir() && (strings.HasSuffix(p, ".mp3") || strings.HasSuffix(p, ".wav")) {
			files = append(files, p)
		}
		return nil
	})
	if len(files) == 0 {
		return nil, errors.New("Demucs finished but wrote no parts")
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, p := range files {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		f, err := zw.CreateHeader(&zip.FileHeader{Name: filepath.Base(p), Method: zip.Store})
		if err != nil {
			return nil, err
		}
		f.Write(b)
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
