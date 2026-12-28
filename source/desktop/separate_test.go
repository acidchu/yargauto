package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Runs the split flow against test/fake/demucs, a script that takes demucs' arguments.
func TestSeparate(t *testing.T) {
	fake, _ := filepath.Abs("../test/fake/demucs")
	if _, err := os.Stat(fake); err != nil {
		t.Skip("no fake demucs")
	}
	os.Setenv("YAC_DEMUCS", fake)
	s := &appServer{token: "tok"}
	call := func(method, url string, body []byte) (int, []byte) {
		req := httptest.NewRequest(method, url, bytes.NewReader(body))
		req.Header.Set("X-YAC-Token", "tok")
		rec := httptest.NewRecorder()
		if url == "/api/caps" {
			s.handleCaps(rec, req)
		} else {
			s.handleSeparate(rec, req)
		}
		return rec.Code, rec.Body.Bytes()
	}
	code, b := call("GET", "/api/caps", nil)
	if code != 200 || !bytes.Contains(b, []byte(`"demucs":true`)) {
		t.Fatalf("caps: %d %s", code, b)
	}
	wav := make([]byte, 1000)
	copy(wav, "RIFF")
	code, b = call("POST", "/api/separate", wav)
	if code != 200 {
		t.Fatalf("start: %d %s", code, b)
	}
	var st struct {
		ID       string
		Progress float64
		Done     bool
		Error    string
	}
	json.Unmarshal(b, &st)
	if code, _ := call("POST", "/api/separate", wav); code != http.StatusConflict {
		t.Fatalf("second job should be refused, got %d", code)
	}
	for i := 0; i < 100 && !st.Done; i++ {
		time.Sleep(50 * time.Millisecond)
		_, b = call("GET", "/api/separate?id="+st.ID, nil)
		json.Unmarshal(b, &st)
	}
	if !st.Done || st.Error != "" {
		t.Fatalf("job: %+v", st)
	}
	code, b = call("GET", "/api/separate?id="+st.ID+"&get=zip", nil)
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if code != 200 || err != nil || len(zr.File) != 6 {
		t.Fatalf("zip: %d %v", code, err)
	}
	// a failing run reports the error text
	os.Setenv("FAKE_FAIL", "1")
	defer os.Unsetenv("FAKE_FAIL")
	_, b = call("POST", "/api/separate", wav)
	json.Unmarshal(b, &st)
	for i := 0; i < 100 && !st.Done; i++ {
		time.Sleep(50 * time.Millisecond)
		_, b = call("GET", "/api/separate?id="+st.ID, nil)
		json.Unmarshal(b, &st)
	}
	if st.Error == "" || !bytes.Contains([]byte(st.Error), []byte("out of memory")) {
		t.Fatalf("expected failure, got %+v", st)
	}
	// no token
	req := httptest.NewRequest("GET", "/api/caps", nil)
	rec := httptest.NewRecorder()
	s.handleCaps(rec, req)
	if rec.Code != 403 {
		t.Fatalf("no token should be refused")
	}
}
