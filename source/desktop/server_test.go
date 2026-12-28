package main

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func songZip(t *testing.T, files map[string]string) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		f, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		f.Write([]byte(body))
	}
	zw.Close()
	return buf.Bytes()
}

func TestSaveSongZip(t *testing.T) {
	dir := t.TempDir()
	z := songZip(t, map[string]string{"Artist - Song/notes.chart": "[Song]", "Artist - Song/song.ini": "[song]"})
	p, err := saveSongZip(z, dir, false)
	if err != nil || p != filepath.Join(dir, "Artist - Song") {
		t.Fatalf("save: %q %v", p, err)
	}
	if b, _ := os.ReadFile(filepath.Join(p, "notes.chart")); string(b) != "[Song]" {
		t.Fatalf("notes.chart not written")
	}
	if _, err := saveSongZip(z, dir, false); !errors.Is(err, errExists) {
		t.Fatalf("second save should report the folder exists, got %v", err)
	}
	if _, err := saveSongZip(z, dir, true); err != nil {
		t.Fatalf("overwrite: %v", err)
	}
	for name, z := range map[string][]byte{
		"path escape": songZip(t, map[string]string{"../evil/notes.chart": "x"}),
		"two folders": songZip(t, map[string]string{"A/x.chart": "x", "B/y.chart": "y"}),
		"nested":      songZip(t, map[string]string{"A/b/c.chart": "x"}),
		"bad name":    songZip(t, map[string]string{"A:B/c.chart": "x"}),
		"not a zip":   []byte("hello"),
	} {
		if _, err := saveSongZip(z, dir, false); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	if _, err := saveSongZip(z, "relative/dir", false); err == nil {
		t.Errorf("relative songs folder should be refused")
	}
}
