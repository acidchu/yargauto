@echo off
rem Opens the Navidrome song downloader (no console window).
start "" "%~dp0python-project\.venv\Scripts\pythonw.exe" "%~dp0navidrome-downloader\navidrome_get.py"
