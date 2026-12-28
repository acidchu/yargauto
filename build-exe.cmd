@echo off
rem Rebuilds "YARG Auto Charter Web.exe". Close the .exe first if it is running.
cd /d "%~dp0"
if not exist .venv-build py -3.11 -m venv .venv-build
.venv-build\Scripts\python.exe -m pip install --quiet pyinstaller || exit /b 1
.venv-build\Scripts\python.exe build_exe.py
