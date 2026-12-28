@echo off
rem Builds both versions on Windows. Needs Python 3 and Go 1.22+. Run from this folder.
setlocal
python build.py || exit /b 1
cd desktop
set GOFLAGS=-mod=mod
set GOPROXY=direct
set GOSUMDB=off
pushd tools\mkres && go run . ..\.. || exit /b 1
popd
set CGO_ENABLED=0
go build -trimpath -ldflags "-H windowsgui -s -w" -o "dist\YARG Auto Charter.exe" . || exit /b 1
echo Built desktop\dist\YARG Auto Charter.exe and dist\yarg-auto-charter.html
