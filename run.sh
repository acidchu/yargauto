#!/usr/bin/env bash
# YARG Auto Charter on Linux.
#
#   ./run.sh --install   once: set up Demucs for "Split into parts" (large download)
#   ./run.sh             this computer only:  http://127.0.0.1:8790
#   ./run.sh --lan       also phones and other computers, with the access code
#
# Without --install it still runs; only "Split into parts" is unavailable.
set -e
cd "$(dirname "$0")"
venv=.venv-linux

if [ "$1" = "--install" ]; then
    python3 -m venv "$venv" || {
        echo "Couldn't create a virtual environment. On Debian or Ubuntu: sudo apt install python3-venv" >&2
        exit 1
    }
    "$venv/bin/python" -m pip install --upgrade pip
    "$venv/bin/python" -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
    "$venv/bin/python" -m pip install demucs numpy   # demucs doesn't list numpy
    echo "Done. Start it with ./run.sh or ./run.sh --lan"
    exit 0
fi

python=python3
if [ -x "$venv/bin/python" ]; then python="$venv/bin/python"; fi
exec "$python" web/server.py "$@"
