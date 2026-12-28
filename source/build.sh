#!/bin/sh
# Builds both versions. Needs Python 3 and Go 1.22+. Run from this folder.
set -e
python3 build.py
cd desktop
export GOFLAGS=-mod=mod GOPROXY=direct GOSUMDB=off   # modules come straight from GitHub
(cd tools/mkres && go run . ../..)
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-H windowsgui -s -w" -o "dist/YARG Auto Charter.exe" .
go build -o dist/yac-dev .
echo "built desktop/dist/YARG Auto Charter.exe and dist/yarg-auto-charter.html"
