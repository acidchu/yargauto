@echo off
rem Same as start-web.cmd, but phones on your network can use it too.
rem The window shows the address to open and the access code. Close it to stop.
start "YARG Auto Charter (phone access)" "%~dp0python-project\.venv\Scripts\python.exe" "%~dp0web\server.py" --lan
