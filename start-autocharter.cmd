@echo off
rem Starts YARG Auto Charter 1.5.1 with the project's Python environment on PATH,
rem so the app can find the Demucs installed there.
set "PATH=%~dp0python-project\.venv\Scripts;%PATH%"
start "" "%~dp0desktop-app-1.5.1\YARG Auto Charter.exe"
