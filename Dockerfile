FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir demucs
# Demucs needs numpy but doesn't list it
RUN pip install --no-cache-dir numpy

WORKDIR /app
COPY config.py ./
COPY web/server.py web/navidrome_panel.js web/
COPY navidrome-downloader/subsonic.py navidrome-downloader/
COPY source/build.py source/
COPY source/app source/app
COPY source/vendor source/vendor

# settings, access code and Demucs models live in /data; charts go to /songs
ENV AUTOCHART_DATA=/data AUTOCHART_SONGS=/songs TORCH_HOME=/data/torch HOME=/data PYTHONUNBUFFERED=1
VOLUME ["/data", "/songs"]
EXPOSE 8790
CMD ["python", "web/server.py", "--lan"]
