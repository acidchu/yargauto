@echo off
rem Starts the one-page version (Auto Charter + Navidrome) and opens it in your browser.
rem Close the minimised window it creates to stop it.
start "YARG Auto Charter (web)" /min "%~dp0python-project\.venv\Scripts\python.exe" "%~dp0web\server.py"
