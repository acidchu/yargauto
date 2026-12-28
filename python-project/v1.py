#!/usr/bin/env python3
"""
Clone Hero / YARG Auto-Chart Generator (MIDI edition)
-------------------------------------------------------
Analyzes an audio file (beat + onset detection) and writes a YARG/Clone
Hero song folder: notes.mid, song.ini, and the audio file.

WHY .mid AND NOT .chart:
YARG's own docs are explicit that lighting ("venue") events only live on
the VENUE track of a notes.mid file, and that notes.chart's own play modes
are limited to 5/6-Fret Guitar and 4/5-Lane/Pro Drums (no lyrics, no
venue). So to get lighting + lyrics in YARG, the chart has to be a real
Standard MIDI File with PART GUITAR / PART VOCALS / VENUE tracks, not the
old plain-text notes.chart this script used to write. If you ever just
want the simpler guitar-only text chart back, the previous .chart-writing
version of this script still works fine in both YARG and Clone Hero.

HONEST LIMITATIONS:
- Lighting is an energy-reactive heuristic (quiet/loud sections mapped to
  a handful of classic venue lighting cues), not real song-structure
  detection -- it has no idea what a "chorus" actually is, just what's
  loud. YARG already auto-generates a (more basic) lightshow for any
  chart with no VENUE track at all, so this is a step up, not a
  from-scratch necessity.
- Lyrics need YOU to supply the words (plain text or a .lrc file) --
  there's no reliable way to transcribe singing from a full mixed track
  without vocal isolation + speech recognition, which is a much bigger
  pipeline than this script. Plain, untimed text gets spread evenly
  across the song, which will drift out of sync with the actual singing;
  a timestamped .lrc file will be far more accurate.
- The generated vocal notes all sit on one placeholder pitch (there's no
  real pitch detection here), so the words will display in time, but
  in-game vocal *scoring* won't reflect real melody accuracy.

METADATA:
Song title / artist / album / genre / year / album art are read straight out
of the input file's own tags (ID3 for mp3/wav, MP4 atoms for m4a/mp4, Vorbis
comments for ogg/opus, FLAC) via mutagen. Any --name/--artist/--genre/--year
flag you pass on the command line overrides the tag; anything neither tagged
nor passed on the command line just falls back to the filename / "Unknown
Artist". Embedded cover art is saved into the song folder as album.png or
album.jpg, which is the file name Clone Hero and YARG both look for.

M4A / AAC NOTE:
libsndfile (soundfile's decoder) can't read AAC audio, so .m4a input is
decoded through librosa's audioread/ffmpeg fallback instead -- ffmpeg must be
installed and on PATH. Like every non-ogg/mp3/opus input, the decoded audio
is then re-encoded to song.ogg in the output folder, since that's the format
YARG/Clone Hero documentation recommends for guaranteed playback (native
.m4a playback in those games is unreliable/unsupported).

STEMS (--stems):
By default, beat/onset/fret analysis reads the full mix, so a vocal
consonant or cymbal hit is just as likely to trigger a note as an actual
guitar/bass hit -- that's the main source of "arbitrary"-feeling charts.
--stems runs Demucs source separation first and charts off the isolated
tracks instead: tempo comes from the drum stem (cleaner rhythmic signal),
notes come from bass+other (the non-vocal, non-drum melodic content). This
needs torch + demucs installed (~1.5 GB, CPU-only is fine) and roughly
doubles processing time (Demucs runs at ~2x realtime on CPU); the first run
also downloads model weights. Falls back to full-mix analysis with a
logged warning if torch/demucs aren't installed or separation fails.

AI PITCH (--ai-pitch):
Fret choice normally comes from spectral centroid (timbral "brightness") --
a heuristic that can't tell a bright cymbal hit from a high guitar note,
which is the other big source of arbitrary-feeling fret choices. --ai-pitch
runs CREPE (a neural pitch-tracking model, via torchcrepe) on the note
signal instead, so frets follow the song's actual pitch contour. Needs
torch + torchcrepe installed (~1.5 GB, shares torch with --stems if both
are used) and runs at roughly 0.4x realtime on CPU (the "tiny" CREPE
model -- much faster than the "full" model at ~2x realtime, and accurate
enough for 5-fret binning). Combines well with --stems (cleaner pitch
tracking on an isolated bass/melodic stem than on the full mix). Falls
back to the spectral-centroid heuristic with a logged warning if
torch/torchcrepe aren't installed or pitch detection fails.

Install dependencies:
    pip install numpy librosa soundfile mido mutagen
    (also requires the ffmpeg executable on PATH for .m4a/.mp4/.aac input)
    (optional, for --stems: pip install torch --index-url https://download.pytorch.org/whl/cpu && pip install demucs)
    (optional, for --ai-pitch: pip install torch --index-url https://download.pytorch.org/whl/cpu && pip install torchcrepe)

Basic usage:
    python clonehero_chart_generator.py song.mp3 --name "Song Title" --artist "Artist Name"
    python clonehero_chart_generator.py song.m4a --lyrics lyrics.lrc --all-difficulties
    python clonehero_chart_generator.py song.mp3 --stems

Then copy the generated folder into YARG's Songs folder and refresh the library.
"""

import argparse
import base64
import os
import re
import shutil
import subprocess
import sys
import tempfile

import numpy as np
import librosa
import soundfile as sf
import mido
import mutagen
from mido import MidiFile, MidiTrack, Message, MetaMessage
from mutagen.flac import Picture
from mutagen.mp4 import MP4Cover

RESOLUTION = 480               # MIDI ticks per quarter note (standard for RB/YARG-style .mid charts)
SNAP_TICKS = RESOLUTION // 4   # quantize notes to 1/16th notes
NOTE_TICKS = RESOLUTION // 16  # short fixed note length so MIDI notes are valid (nonzero duration)
MIN_NOTE_GAP_SEC = 0.09        # discard onsets closer together than this
CHORD_PERCENTILE = 30          # onset-strength percentile that triggers a chord -- a real Harmonix
                                # RB2 chart (Let Forever Be) came out ~80% chords on Expert guitar;
                                # the old value of 90 (top decile only) produced under 2%
NATIVE_AUDIO_EXTS = {".ogg", ".mp3", ".opus"}
COVER_EXT_BY_MIME = {"image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg"}

# PART GUITAR note numbers: green = base, red/yellow/blue/orange = base+1..+4.
# This mapping (Expert 96-100, Hard 84-88, Medium 72-76, Easy 60-64) is the
# long-standing Rock Band/Guitar Hero customs convention used by Clone Hero
# and YARG alike. No HOPO/tap/open-note modifiers are written -- both games
# auto-detect HOPOs from note spacing (same behavior this script already
# relied on for the .chart format), which keeps this mapping simple and low-risk.
GUITAR_BASE_NOTE = {"Easy": 60, "Medium": 72, "Hard": 84, "Expert": 96}

DIFFICULTY_KEEP_RATIO = {"Hard": 0.65, "Medium": 0.40, "Easy": 0.22}

# A conservative subset of the classic venue lighting cue vocabulary (low
# energy -> high energy). YARG supports quite a few more (searchlights,
# silhouettes, etc.) -- these are the ones spelled consistently enough
# across sources that I'm confident in the exact token text.
LIGHTING_CUES = ["dischord", "cool_manual", "verse", "warm_manual", "chorus"]
VOCAL_NOTE = 60  # placeholder pitch for all lyric notes -- see docstring


def sanitize(name):
    return re.sub(r'[\\/:*?"<>|]', "", name).strip()


# ---------------------------------------------------------------- analysis --

def load_audio(path):
    try:
        y, sr = librosa.load(path, sr=None, mono=True)
    except Exception as e:
        ext = os.path.splitext(path)[1].lower()
        if ext in (".m4a", ".mp4", ".aac"):
            raise RuntimeError(
                f"Couldn't decode {path}. .m4a/.aac decoding needs the ffmpeg "
                "executable on PATH (soundfile's libsndfile can't read AAC). "
                "Install ffmpeg and try again."
            ) from e
        raise
    duration = librosa.get_duration(y=y, sr=sr)
    return y, sr, duration


STEM_MODEL = "htdemucs"  # 4-stem: drums / bass / other / vocals
STEM_NAMES = ("drums", "bass", "other", "vocals")


def separate_stems(audio_path, device="cpu"):
    """Runs Demucs source separation on the input file. Returns (stems,
    stem_sr): stems is {"drums"/"bass"/"other"/"vocals": mono numpy array},
    stem_sr is the sample rate the wav files came out at.

    Shells out to `python -m demucs` rather than calling the Demucs Python
    API in-process, so the rest of this script doesn't need torch/demucs
    importable just to run -- only actually invoked when --stems is
    passed. Output is redirected to a log file (not captured in memory)
    since separation can print a lot of progress-bar noise."""
    with tempfile.TemporaryDirectory(prefix="autochart_stems_") as out_dir:
        cmd = [
            sys.executable, "-m", "demucs",
            "-n", STEM_MODEL, "-d", device, "--float32",
            "-o", out_dir, audio_path,
        ]
        log_path = os.path.join(out_dir, "demucs.log")
        with open(log_path, "w", encoding="utf-8") as log_file:
            returncode = subprocess.call(cmd, stdout=log_file, stderr=subprocess.STDOUT)
        if returncode != 0:
            with open(log_path, encoding="utf-8", errors="replace") as log_file:
                tail = log_file.read()[-2000:]
            raise RuntimeError(f"Demucs separation failed:\n{tail}")

        track_name = os.path.splitext(os.path.basename(audio_path))[0]
        stem_dir = os.path.join(out_dir, STEM_MODEL, track_name)
        stems, stem_sr = {}, None
        for stem_name in STEM_NAMES:
            data, stem_sr = sf.read(os.path.join(stem_dir, f"{stem_name}.wav"), dtype="float32", always_2d=True)
            stems[stem_name] = data.mean(axis=1)  # downmix to mono
        return stems, stem_sr


def detect_beats(y, sr, duration, fixed_bpm=None):
    if fixed_bpm:
        step = 60.0 / fixed_bpm
        beat_times = np.arange(0, duration + step, step)
        return beat_times, fixed_bpm

    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, units="frames")
    tempo = float(np.atleast_1d(tempo)[0])
    beat_times = librosa.frames_to_time(beat_frames, sr=sr)
    beat_times = np.unique(beat_times)

    if len(beat_times) < 2:
        step = 60.0 / 120.0
        beat_times = np.arange(0, (duration or 60) + step, step)
        tempo = 120.0
    return beat_times, tempo


def detect_onsets(y, sr):
    onset_frames = librosa.onset.onset_detect(y=y, sr=sr, backtrack=True, units="frames")
    onset_times = librosa.frames_to_time(onset_frames, sr=sr)

    strength_env = librosa.onset.onset_strength(y=y, sr=sr)
    strength_times = librosa.frames_to_time(np.arange(len(strength_env)), sr=sr)
    onset_strengths = np.interp(onset_times, strength_times, strength_env)
    return onset_times, onset_strengths


def spectral_centroid_values(onset_times, y, sr):
    """Per-onset timbral brightness (Hz) -- the original fret-ranking
    heuristic. It confuses timbre with pitch (a bright cymbal hit and a
    high guitar note look the same to it), which is the main source of
    "arbitrary"-feeling fret choices. Kept as the fallback for when AI
    pitch detection isn't requested or isn't available."""
    if len(onset_times) == 0:
        return np.array([])
    centroid = librosa.feature.spectral_centroid(y=y, sr=sr)[0]
    centroid_times = librosa.frames_to_time(np.arange(len(centroid)), sr=sr)
    return np.interp(onset_times, centroid_times, centroid)


PITCH_MODEL = "tiny"  # torchcrepe model size: "tiny" ~0.4x realtime on CPU, "full" ~2x realtime, more accurate


def pitch_values(onset_times, y, sr, device="cpu"):
    """Per-onset pitch (MIDI note number) via CREPE (torchcrepe) neural
    pitch tracking -- a real pitch estimate instead of a timbre proxy, so
    fret choices track the actual melodic/bass line instead of just
    "loud and bright vs. quiet and dull". Imports torch/torchcrepe lazily;
    only pulled in when AI pitch detection is requested."""
    if len(onset_times) == 0:
        return np.array([])
    import torch
    import torchcrepe

    audio = torch.from_numpy(np.asarray(y, dtype=np.float32)).unsqueeze(0)
    hop_length = max(1, int(sr / 100))  # 10ms hop
    pitch_hz, periodicity = torchcrepe.predict(
        audio, sr, hop_length=hop_length, fmin=50.0, fmax=1200.0,
        model=PITCH_MODEL, return_periodicity=True, device=device, batch_size=2048,
    )
    # Median-filter to smooth over the stray octave jumps CREPE tends to
    # produce in unvoiced/noisy stretches, before sampling at onset times.
    pitch_hz = torchcrepe.filter.median(pitch_hz, 3).squeeze(0).numpy()
    frame_times = np.arange(len(pitch_hz)) * hop_length / sr
    pitch_hz_at_onsets = np.interp(onset_times, frame_times, pitch_hz)
    return librosa.hz_to_midi(np.maximum(pitch_hz_at_onsets, 1e-5))


def assign_frets(values):
    """Bins per-onset values (spectral centroid Hz from
    spectral_centroid_values, or MIDI pitch from pitch_values) into 5
    frets via quantiles of the song's own range for that value."""
    if len(values) == 0:
        return np.array([], dtype=int)
    edges = np.quantile(values, [0.2, 0.4, 0.6, 0.8])
    return np.digitize(values, edges)


# --------------------------------------------------------------- metadata --

_YEAR_RE = re.compile(r"\d{4}")


def _clean_year(raw):
    """Tags often store a full date ('2021-05-14T00:00:00Z'); keep just the year."""
    if not raw:
        return None
    m = _YEAR_RE.search(str(raw))
    return m.group(0) if m else str(raw).strip() or None


def _first(tags, *keys):
    for key in keys:
        try:
            value = tags[key]
        except (KeyError, TypeError):
            continue
        if not value:
            continue
        return value[0] if isinstance(value, list) else value
    return None


def extract_metadata(path):
    """Reads title/artist/album/genre/year + embedded cover art from the audio
    file's own tags (ID3 / MP4 atoms / Vorbis comments / FLAC) via mutagen.
    Returns a dict with any of those keys missing/None if the file has no
    tags, is untagged, or the format isn't recognized -- callers should treat
    every field as optional."""
    meta = {"title": None, "artist": None, "album": None, "genre": None, "year": None, "cover": None}
    try:
        audio = mutagen.File(path)
    except Exception:
        return meta
    if audio is None or audio.tags is None:
        return meta
    tags = audio.tags

    if hasattr(tags, "getall"):  # ID3 (mp3, some wav)
        def id3_text(frame_id):
            frame = tags.get(frame_id)
            return str(frame.text[0]) if frame is not None and frame.text else None

        meta["title"] = id3_text("TIT2")
        meta["artist"] = id3_text("TPE1")
        meta["album"] = id3_text("TALB")
        meta["genre"] = id3_text("TCON")
        meta["year"] = _clean_year(id3_text("TDRC") or id3_text("TYER"))
        pics = tags.getall("APIC")
        if pics:
            meta["cover"] = (pics[0].data, pics[0].mime)

    elif "\xa9nam" in tags or "covr" in tags:  # MP4/M4A atoms
        meta["title"] = _first(tags, "\xa9nam")
        meta["artist"] = _first(tags, "\xa9ART")
        meta["album"] = _first(tags, "\xa9alb")
        meta["genre"] = _first(tags, "\xa9gen")
        meta["year"] = _clean_year(_first(tags, "\xa9day"))
        covers = tags.get("covr")
        if covers:
            cov = covers[0]
            mime = "image/png" if cov.imageformat == MP4Cover.FORMAT_PNG else "image/jpeg"
            meta["cover"] = (bytes(cov), mime)

    else:  # Vorbis comments: FLAC / OGG Vorbis / OGG Opus
        meta["title"] = _first(tags, "title")
        meta["artist"] = _first(tags, "artist")
        meta["album"] = _first(tags, "album")
        meta["genre"] = _first(tags, "genre")
        meta["year"] = _clean_year(_first(tags, "date", "year"))
        pictures = getattr(audio, "pictures", None)
        if pictures:
            meta["cover"] = (pictures[0].data, pictures[0].mime)
        else:
            block = _first(tags, "metadata_block_picture")
            if block:
                try:
                    pic = Picture(base64.b64decode(block))
                    meta["cover"] = (pic.data, pic.mime)
                except Exception:
                    pass

    return meta


def save_cover_art(cover, folder):
    """cover: (bytes, mime) tuple from extract_metadata(). Writes album.png/
    album.jpg -- the file name Clone Hero and YARG both look for -- and
    returns the file name, or None if there was no embedded art."""
    if not cover:
        return None
    data, mime = cover
    ext = COVER_EXT_BY_MIME.get(mime, ".jpg")
    filename = "album" + ext
    with open(os.path.join(folder, filename), "wb") as f:
        f.write(data)
    return filename


# ------------------------------------------------------------- pure logic --
# (kept free of librosa/mido calls so the tick/timing math can be unit
# tested without needing the audio/MIDI libraries installed)

def filter_min_gap(times, strengths, min_gap):
    if len(times) == 0:
        return times, strengths
    keep = [0]
    for i in range(1, len(times)):
        if times[i] - times[keep[-1]] < min_gap:
            if strengths[i] > strengths[keep[-1]]:
                keep[-1] = i
        else:
            keep.append(i)
    keep = np.array(keep)
    return times[keep], strengths[keep]


def time_to_tick(t, beat_times, resolution):
    n = len(beat_times)
    if n < 2:
        return int(round(t * resolution))
    if t <= beat_times[0]:
        slope = resolution / (beat_times[1] - beat_times[0])
        return max(0, int(round((t - beat_times[0]) * slope)))
    if t >= beat_times[-1]:
        slope = resolution / (beat_times[-1] - beat_times[-2])
        base_tick = (n - 1) * resolution
        return int(round(base_tick + (t - beat_times[-1]) * slope))
    idx = min(max(int(np.searchsorted(beat_times, t) - 1), 0), n - 2)
    seg_start, seg_end = beat_times[idx], beat_times[idx + 1]
    frac = (t - seg_start) / (seg_end - seg_start)
    return int(round(idx * resolution + frac * resolution))


def build_tempo_map(beat_times, resolution, merge_tol_bpm=0.5):
    events = []
    n = len(beat_times)
    last_bpm = None
    for i in range(n - 1):
        interval = beat_times[i + 1] - beat_times[i]
        if interval <= 0:
            continue
        bpm = 60.0 / interval
        if last_bpm is None or abs(bpm - last_bpm) > merge_tol_bpm:
            events.append((i * resolution, bpm))
            last_bpm = bpm
    if not events:
        events.append((0, 120.0))
    return events


def energy_bin_at_tick(energy_bins, tick):
    for start, end, b, _mean in energy_bins:
        if start <= tick < end:
            return b
    return 2  # neutral default for a tick that falls outside every window (e.g. right at the song's tail)


ENERGY_STRENGTH_MULTIPLIER = {0: 0.55, 1: 0.75, 2: 1.0, 3: 1.3, 4: 1.7}


def apply_energy_intensity(onset_times, onset_strengths, energy_bins, beat_times, resolution):
    """Scales each onset's strength by how energetic its section of the
    song is (same energy windows as the venue lighting cues -- see
    compute_energy_bins). Downstream, both filter_min_gap's conflict
    resolution and build_notes's chord threshold key off strength, so this
    one scaling pass alone makes quiet sections naturally sparser and
    chord-free, and loud sections denser and chordier, without needing
    separate density/chord logic for each."""
    if len(onset_times) == 0:
        return onset_strengths
    scaled = onset_strengths.copy()
    for i, t in enumerate(onset_times):
        tick = time_to_tick(t, beat_times, resolution)
        scaled[i] *= ENERGY_STRENGTH_MULTIPLIER.get(energy_bin_at_tick(energy_bins, tick), 1.0)
    return scaled


def build_notes(onset_times, strengths, frets, beat_times, resolution, snap_ticks, chords_enabled, chord_percentile=CHORD_PERCENTILE):
    events = {}
    if len(onset_times) == 0:
        return events
    threshold = np.percentile(strengths, chord_percentile) if (chords_enabled and len(strengths)) else None
    for t, s, f in zip(onset_times, strengths, frets):
        tick = time_to_tick(t, beat_times, resolution)
        tick = int(round(tick / snap_ticks) * snap_ticks)
        fret_set = events.setdefault(tick, set())
        fret_set.add(int(f))
        if threshold is not None and s >= threshold:
            fret_set.add(int(f) + 1 if f < 4 else int(f) - 1)
    return events


def thin_events(events, keep_ratio):
    ticks = sorted(events.keys())
    if keep_ratio >= 1.0:
        return {t: set(events[t]) for t in ticks}
    step = max(1, round(1 / keep_ratio))
    return {t: {min(events[t])} for t in ticks[::step]}


def apply_repeated_patterns(events, repeated_windows):
    """For windows flagged as repeats of an earlier window (see
    find_repeated_windows), overwrites that window's independently-derived
    notes with a tick-shifted copy of the source window's notes. Real
    charts repeat the identical pattern for a repeated riff/chorus;
    independently re-deriving notes for each repeat produces a
    different-feeling pattern for what's actually the same musical phrase,
    which is a big part of what makes a chart feel arbitrary rather than
    learnable."""
    repeats = [(s, e, src) for s, e, src in repeated_windows if src is not None]
    if not repeats:
        return events
    new_events = dict(events)
    for start_tick, end_tick, source_start_tick in repeats:
        shift = start_tick - source_start_tick
        span = end_tick - start_tick
        for tick in list(new_events.keys()):
            if start_tick <= tick < end_tick:
                del new_events[tick]
        for tick, frets in events.items():
            if source_start_tick <= tick < source_start_tick + span:
                new_events[tick + shift] = set(frets)
    return new_events


def compute_energy_bins(y, sr, beat_times, resolution, window_beats=8):
    """Buckets the song into ~window_beats-long windows and ranks each by
    mean RMS energy into 5 bins (0=quietest .. 4=loudest), plus the raw
    mean for picking out a single peak window. Shared by venue lighting
    (which window gets which cue) and note-generation intensity (denser,
    chordier notes in loud sections; sparser, chord-free notes in quiet
    ones) so both agree on which parts of the song are "loud". Returns a
    list of (start_tick, end_tick, bin, raw_mean_rms)."""
    if len(beat_times) < window_beats + 1:
        end_tick = int(round(beat_times[-1] * resolution)) if len(beat_times) > 0 else resolution
        return [(0, max(end_tick, resolution), 2, 0.0)]

    rms = librosa.feature.rms(y=y)[0]
    rms_times = librosa.frames_to_time(np.arange(len(rms)), sr=sr)

    window_ticks, window_means = [], []
    for i in range(0, len(beat_times) - 1, window_beats):
        j = min(i + window_beats, len(beat_times) - 1)
        t0, t1 = beat_times[i], beat_times[j]
        mask = (rms_times >= t0) & (rms_times < t1)
        window_means.append(float(np.mean(rms[mask])) if mask.any() else 0.0)
        window_ticks.append((i * resolution, j * resolution))

    window_means_arr = np.array(window_means)
    edges = np.quantile(window_means_arr, [0.2, 0.4, 0.6, 0.8])
    bins = np.digitize(window_means_arr, edges)
    return [(t0, t1, int(b), m) for (t0, t1), b, m in zip(window_ticks, bins, window_means)]


def build_lighting_events(y, sr, beat_times, resolution, window_beats=8):
    """Maps each energy-ranked window (see compute_energy_bins) into a
    small set of venue lighting cues. This is an energy heuristic, not
    real structure detection."""
    energy_bins = compute_energy_bins(y, sr, beat_times, resolution, window_beats)
    if len(energy_bins) <= 1:
        return [(0, "default")]

    means = [m for _, _, _, m in energy_bins]
    peak_idx = int(np.argmax(means))

    events, last_cue = [], None
    for idx, (tick, _end, b, _m) in enumerate(energy_bins):
        cue = "default" if idx == 0 else ("stomp" if idx == peak_idx else LIGHTING_CUES[b])
        if cue != last_cue:
            events.append((tick, cue))
            last_cue = cue
    return events


def find_repeated_windows(y, sr, beat_times, resolution, window_beats=16, similarity_threshold=0.85):
    """Detects windows of the song that are melodically/harmonically
    near-identical to an earlier window -- a repeated chorus, a repeated
    verse, a riff that comes back -- via beat-synchronous chroma
    *sequence* similarity: each window is represented as one chroma
    vector per beat (not a single vector averaged over the whole window),
    and two windows only match if their chroma tracks the same beat-by-
    beat, i.e. the actual melodic/harmonic contour matches, not just the
    overall pitch-class mix. A single averaged vector per window doesn't
    capture ordering at all -- on a harmonically static song (a drone,
    ambient pads, one sustained key throughout) it will happily call any
    two windows "the same", which was collapsing entire songs into one
    repeated loop of the first section.

    Chroma similarity alone still isn't enough, though: a quiet intro and
    the full-energy chorus can share the same underlying chords/key and
    look identical to chroma while being clearly different sections. So a
    candidate match also has to land in the same or an adjacent RMS-energy
    quintile (same idea as compute_energy_bins) -- real repeated sections (a
    chorus that comes back, a riff reprised at the same intensity) keep a
    similar energy level; a quiet verse growing into a loud chorus does
    not, even over the same chords.

    window_beats defaults to a longer span than the energy/lighting
    windows since a musical phrase (verse, chorus) is usually several
    bars, not one or two. Returns a list of
    (start_tick, end_tick, source_start_tick), where source_start_tick is
    None for a window's first occurrence, or the start tick of the
    earliest matching prior window otherwise."""
    if len(beat_times) < window_beats + 1:
        return []

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    beat_frames = librosa.time_to_frames(beat_times, sr=sr)
    # sync() returns len(beat_frames)+1 columns (audio before the first
    # beat, then one column per inter-beat interval, then after the
    # last); column i+1 is the interval [beat_times[i], beat_times[i+1]),
    # which lines up with how windows are already indexed by beat below.
    beat_chroma = librosa.util.sync(chroma, beat_frames, aggregate=np.mean)[:, 1:]
    norms = np.linalg.norm(beat_chroma, axis=0, keepdims=True)
    beat_chroma = beat_chroma / np.maximum(norms, 1e-9)

    rms = librosa.feature.rms(y=y)[0]
    rms_times = librosa.frames_to_time(np.arange(len(rms)), sr=sr)

    windows = []
    for i in range(0, len(beat_times) - 1, window_beats):
        j = min(i + window_beats, len(beat_times) - 1)
        t0, t1 = beat_times[i], beat_times[j]
        mask = (rms_times >= t0) & (rms_times < t1)
        mean_rms = float(np.mean(rms[mask])) if mask.any() else 0.0
        windows.append((i * resolution, j * resolution, i, j, mean_rms))

    # Same quintile-bin idea as compute_energy_bins (0=quietest..4=loudest
    # among this song's own windows), computed at this function's own
    # window size. A raw percentage tolerance still let e.g. a bin-1
    # window match a bin-4 window (a 28% difference slipped under a 35%
    # bar); requiring same-or-adjacent bin is a stricter, more principled
    # version of "these two sections feel similarly loud".
    rms_means = np.array([w[4] for w in windows])
    energy_bin = np.digitize(rms_means, np.quantile(rms_means, [0.2, 0.4, 0.6, 0.8])) if len(rms_means) >= 5 else np.zeros(len(rms_means), dtype=int)

    results = []  # [start_tick, end_tick, source_start_tick, match_similarity]
    for idx, (start_tick, end_tick, i, j, _energy) in enumerate(windows):
        source_start_tick, best_sim = None, None
        seq = beat_chroma[:, i:j]
        for prev in range(idx):
            prev_start_tick, _prev_end, pi, pj, _prev_energy = windows[prev]
            if abs(int(energy_bin[idx]) - int(energy_bin[prev])) > 1:
                continue
            prev_seq = beat_chroma[:, pi:pj]
            if prev_seq.shape[1] != seq.shape[1] or seq.shape[1] == 0:
                continue
            # mean per-beat cosine similarity across the window, i.e. how
            # closely the chroma sequence tracks beat-for-beat
            sim = float(np.mean(np.sum(seq * prev_seq, axis=0)))
            if sim >= similarity_threshold:
                source_start_tick, best_sim = prev_start_tick, sim
                break
        results.append([start_tick, end_tick, source_start_tick, best_sim])

    # Safety cap: even a genuinely loop-heavy song shouldn't have almost
    # every window collapse into a repeat -- if more than half of them
    # matched, keep only the strongest matches and let the rest fall back
    # to independently-derived notes. This is a backstop against the
    # match heuristic misfiring on some edge case, not a claim that high
    # repeat rates are inherently wrong (plenty of genuinely loop-based
    # music would legitimately match a lot).
    matched = [r for r in results if r[2] is not None]
    cap = max(1, len(windows) // 2)
    if len(matched) > cap:
        matched.sort(key=lambda r: r[3], reverse=True)
        for r in matched[cap:]:
            r[2] = None

    return [(s, e, src) for s, e, src, _sim in results]


_LRC_RE = re.compile(r'^\[(\d+):(\d+(?:\.\d+)?)\](.*)$')


def parse_lyrics_file(path, duration):
    """Returns a list of (time_seconds, word). Timestamped .lrc lines are
    honored (words within a line are spread evenly up to the next
    timestamp); otherwise every whitespace-separated word in the file is
    spread evenly across the whole song -- a rough approximation that will
    need retiming for anything but the simplest use."""
    with open(path, encoding="utf-8") as f:
        raw_lines = [line.strip() for line in f if line.strip()]

    timed = []
    for line in raw_lines:
        m = _LRC_RE.match(line)
        if m:
            minutes, seconds, text = m.groups()
            words = text.strip().split()
            if words:
                timed.append((int(minutes) * 60 + float(seconds), words))

    if timed:
        events = []
        for i, (t, words) in enumerate(timed):
            t_next = timed[i + 1][0] if i + 1 < len(timed) else t + 2.0
            span = max(t_next - t, 0.1)
            for w_i, w in enumerate(words):
                events.append((t + span * w_i / len(words), w))
        return events

    words = " ".join(raw_lines).split()
    if not words:
        return []
    step = duration / len(words)
    return [(i * step, w) for i, w in enumerate(words)]


# ------------------------------------------------------------------ output --

def _events_to_track(events, track_name):
    """events: list of (abs_tick, message-with-time=0). Sorts by tick and
    converts to the delta-time encoding a MIDI track needs."""
    track = MidiTrack()
    track.append(MetaMessage("track_name", name=track_name, time=0))
    last_tick = 0
    for abs_tick, msg in sorted(events, key=lambda e: e[0]):
        delta = max(0, abs_tick - last_tick)
        track.append(msg.copy(time=delta))
        last_tick = abs_tick
    track.append(MetaMessage("end_of_track", time=0))
    return track


def write_midi(path, tempo_events, difficulty_events, lighting_events, lyric_tick_events, resolution):
    mid = MidiFile(type=1, ticks_per_beat=resolution)

    conductor = MidiTrack()
    conductor.append(MetaMessage("track_name", name="", time=0))
    conductor.append(MetaMessage("time_signature", numerator=4, denominator=4, time=0))
    last_tick = 0
    for tick, bpm in sorted(tempo_events, key=lambda e: e[0]):
        conductor.append(MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=max(0, tick - last_tick)))
        last_tick = tick
    conductor.append(MetaMessage("end_of_track", time=0))
    mid.tracks.append(conductor)

    guitar_events = []
    for diff, events in difficulty_events.items():
        base = GUITAR_BASE_NOTE[diff]
        for tick, frets in events.items():
            for fret in frets:
                note = base + fret
                guitar_events.append((tick, Message("note_on", note=note, velocity=100, time=0)))
                guitar_events.append((tick + NOTE_TICKS, Message("note_off", note=note, velocity=0, time=0)))
    mid.tracks.append(_events_to_track(guitar_events, "PART GUITAR"))

    if lighting_events:
        venue_events = [(tick, MetaMessage("text", text=f"[lighting ({cue})]", time=0)) for tick, cue in lighting_events]
        mid.tracks.append(_events_to_track(venue_events, "VENUE"))

    if lyric_tick_events:
        vocal_events = []
        for tick, word in lyric_tick_events:
            vocal_events.append((tick, MetaMessage("lyrics", text=word, time=0)))
            vocal_events.append((tick, Message("note_on", note=VOCAL_NOTE, velocity=100, time=0)))
            vocal_events.append((tick + NOTE_TICKS, Message("note_off", note=VOCAL_NOTE, velocity=0, time=0)))
        mid.tracks.append(_events_to_track(vocal_events, "PART VOCALS"))

    mid.save(path)


def write_song_ini(path, meta):
    lines = ["[song]"]
    lines.append(f'name = {meta["name"]}')
    lines.append(f'artist = {meta["artist"]}')
    lines.append(f'charter = {meta["charter"]}')
    if meta.get("album"):
        lines.append(f'album = {meta["album"]}')
    if meta.get("genre"):
        lines.append(f'genre = {meta["genre"]}')
    if meta.get("year"):
        lines.append(f'year = {meta["year"]}')
    lines.append("diff_guitar = -1")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


def prepare_audio_output(input_path, folder, y, sr):
    ext = os.path.splitext(input_path)[1].lower()
    if ext in NATIVE_AUDIO_EXTS:
        dest = os.path.join(folder, "song" + ext)
        shutil.copy(input_path, dest)
        return os.path.basename(dest)

    # soundfile's bundled libsndfile_x64.dll (1.2.2.0) has a real, reliably
    # reproducible stack-overflow bug (0xC00000FD) in its OGG/Vorbis
    # *encoder* on this build -- confirmed via Windows Event Viewer's crash
    # report naming that exact DLL as the faulting module, not anything
    # threading/subprocess/JIT-related. libsndfile can still *read* OGG
    # fine (used elsewhere for stem wav files, WAV in general, etc.); it's
    # specifically writing Vorbis that's broken. Route through ffmpeg
    # instead (already a hard dependency here for m4a decoding, and its
    # Vorbis encoder is unaffected) via an intermediate WAV file.
    dest = os.path.join(folder, "song.ogg")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        tmp_wav = tmp.name
    try:
        sf.write(tmp_wav, y, sr, format="WAV")
        result = subprocess.run(
            ["ffmpeg", "-y", "-i", tmp_wav, "-c:a", "libvorbis", "-q:a", "5", dest],
            capture_output=True, encoding="utf-8", errors="replace",
        )
        if result.returncode != 0:
            raise RuntimeError(f"ffmpeg OGG encode failed:\n{result.stderr[-2000:]}")
    finally:
        os.remove(tmp_wav)
    return os.path.basename(dest)


# ------------------------------------------------------------------ pipeline --

DEFAULT_PARAMS = {
    "name": None, "artist": None, "album": None, "genre": None, "year": None,
    "charter": "AutoChart", "bpm": None, "all_difficulties": False,
    "no_chords": False, "no_lighting": False, "no_cover": False,
    "lyrics": None, "output": None, "stems": False, "ai_pitch": False,
}


def generate_chart(audio_path, params=None, log=print):
    """Runs the full analyze -> chart -> write pipeline for one audio file.
    params overrides DEFAULT_PARAMS (see that dict for the accepted keys);
    any params entry left None falls back to the file's own tags where
    applicable. log(str) is called for each progress message -- pass a GUI
    hook instead of the default print to report progress there instead.
    Returns the output folder path."""
    p = dict(DEFAULT_PARAMS)
    if params:
        p.update({k: v for k, v in params.items() if v is not None})

    log("Reading embedded tags ...")
    file_meta = extract_metadata(audio_path)
    found = [k for k in ("title", "artist", "album", "genre", "year") if file_meta.get(k)]
    if found or file_meta.get("cover"):
        bits = [f"{k}={file_meta[k]!r}" for k in found]
        if file_meta.get("cover"):
            bits.append("cover art")
        log("  found: " + ", ".join(bits))
    else:
        log("  no usable tags found")

    name = p["name"] or file_meta["title"] or os.path.splitext(os.path.basename(audio_path))[0]
    artist = p["artist"] or file_meta["artist"] or "Unknown Artist"
    album = p["album"] or file_meta["album"] or ""
    genre = p["genre"] or file_meta["genre"] or ""
    year = p["year"] or file_meta["year"] or ""

    log(f"Loading {audio_path} ...")
    y, sr, duration = load_audio(audio_path)

    # Output folder + the game-audio file get written now rather than at
    # the end, so a real audio file exists even if stem separation or
    # later analysis fails partway through.
    folder_name = p["output"] or sanitize(f"{artist} - {name}")
    os.makedirs(folder_name, exist_ok=True)

    log("Writing audio ...")
    prepare_audio_output(audio_path, folder_name, y, sr)

    if not p["no_cover"] and file_meta.get("cover"):
        cover_name = save_cover_art(file_meta["cover"], folder_name)
        log(f"Writing {cover_name} ...")

    # By default, beat/onset/fret analysis all read the full mix, which
    # blends vocals, drums, bass, and guitar/keys together -- that's what
    # makes note placement feel arbitrary (a vocal consonant or cymbal hit
    # is just as likely to trigger a note as an actual guitar/bass hit).
    # With stems on, tempo comes from the isolated drum track (a cleaner
    # rhythmic signal) and notes come from bass+other (the non-vocal,
    # non-drum melodic content), so the chart tracks the actual instrument.
    beat_y, beat_sr = y, sr
    note_y, note_sr = y, sr
    if p["stems"]:
        log("Separating stems (drums/bass/other/vocals) via Demucs -- "
            "first run downloads model weights, CPU separation runs ~2x realtime ...")
        try:
            stems, stem_sr = separate_stems(audio_path)
            beat_y, beat_sr = stems["drums"], stem_sr
            note_y, note_sr = stems["bass"] + stems["other"], stem_sr
            log("  stems ready")
        except Exception as e:
            log(f"  stem separation unavailable ({e}); falling back to full-mix analysis")

    log("Detecting beats / tempo ...")
    beat_times, tempo = detect_beats(beat_y, beat_sr, duration, fixed_bpm=p["bpm"])
    log(f"  ~{tempo:.1f} BPM, {len(beat_times)} beats")

    log("Detecting onsets ...")
    onset_times, onset_strengths = detect_onsets(note_y, note_sr)
    onset_times, onset_strengths = filter_min_gap(onset_times, onset_strengths, MIN_NOTE_GAP_SEC)
    log(f"  {len(onset_times)} note candidates")

    # Quiet/loud sections (same energy windows the venue lighting cues
    # use) shape onset strength before chords: loud sections get more
    # chords, quiet sections get fewer/none, without dropping the base
    # note stream itself -- charts need a fairly continuous note stream to
    # be playable, so intensity should change *what* plays, not *whether*
    # something plays.
    energy_bins = compute_energy_bins(y, sr, beat_times, RESOLUTION)
    onset_strengths = apply_energy_intensity(onset_times, onset_strengths, energy_bins, beat_times, RESOLUTION)

    log("Assigning frets ...")
    fret_values = None
    if p["ai_pitch"]:
        log("  running AI pitch detection (CREPE) -- CPU inference runs ~0.4x realtime ...")
        try:
            fret_values = pitch_values(onset_times, note_y, note_sr)
            log("  pitch detection ready")
        except Exception as e:
            log(f"  AI pitch detection unavailable ({e}); falling back to timbre heuristic")
    if fret_values is None:
        fret_values = spectral_centroid_values(onset_times, note_y, note_sr)
    frets = assign_frets(fret_values)

    tempo_events = build_tempo_map(beat_times, RESOLUTION)

    log("Building Expert chart ...")
    expert_events = build_notes(
        onset_times, onset_strengths, frets, beat_times, RESOLUTION, SNAP_TICKS,
        chords_enabled=not p["no_chords"],
    )

    # Repeated musical phrases (a chorus or riff that comes back) get the
    # exact same note pattern as their first occurrence instead of an
    # independently re-derived one, so the chart is learnable/memorable
    # the way a real charter's would be.
    repeated_windows = find_repeated_windows(y, sr, beat_times, RESOLUTION)
    repeats = sum(1 for _, _, src in repeated_windows if src is not None)
    if repeats:
        expert_events = apply_repeated_patterns(expert_events, repeated_windows)
        log(f"  found {repeats} repeated section(s) (chorus/riff) -- reusing their note pattern")

    difficulty_events = {"Expert": expert_events}
    if p["all_difficulties"]:
        for diff_name, ratio in DIFFICULTY_KEEP_RATIO.items():
            difficulty_events[diff_name] = thin_events(expert_events, ratio)

    lighting_events = [] if p["no_lighting"] else build_lighting_events(y, sr, beat_times, RESOLUTION)
    if lighting_events:
        log(f"Building lighting ... {len(lighting_events)} cue changes")

    lyric_tick_events = []
    if p["lyrics"]:
        log(f"Reading lyrics from {p['lyrics']} ...")
        raw_lyrics = parse_lyrics_file(p["lyrics"], duration)
        lyric_tick_events = [(time_to_tick(t, beat_times, RESOLUTION), w) for t, w in raw_lyrics]
        log(f"  {len(lyric_tick_events)} lyric events")

    meta = {"name": name, "artist": artist, "album": album, "charter": p["charter"], "genre": genre, "year": year}

    log("Writing notes.mid ...")
    write_midi(os.path.join(folder_name, "notes.mid"), tempo_events, difficulty_events, lighting_events, lyric_tick_events, RESOLUTION)

    log("Writing song.ini ...")
    write_song_ini(os.path.join(folder_name, "song.ini"), meta)

    return folder_name


# -------------------------------------------------------------------- main --

def main():
    parser = argparse.ArgumentParser(description="Auto-generate a YARG/Clone Hero .mid chart from an audio file.")
    parser.add_argument("audio", help="Path to the input audio file (mp3/wav/ogg/flac/opus/m4a)")
    parser.add_argument("--name", default=None, help="Song title (default: embedded tag, else audio filename)")
    parser.add_argument("--artist", default=None, help="Artist name (default: embedded tag, else 'Unknown Artist')")
    parser.add_argument("--album", default=None, help="Album name (default: embedded tag)")
    parser.add_argument("--charter", default="AutoChart", help="Charter name shown in-game")
    parser.add_argument("--genre", default=None, help="Default: embedded tag")
    parser.add_argument("--year", default=None, help="Default: embedded tag")
    parser.add_argument("--no-cover", action="store_true", help="Don't extract embedded cover art")
    parser.add_argument("--bpm", type=float, default=None, help="Force a fixed BPM instead of auto-detecting")
    parser.add_argument("--all-difficulties", action="store_true", help="Also generate Hard/Medium/Easy by thinning Expert")
    parser.add_argument("--no-chords", action="store_true", help="Disable automatic chords on strong hits")
    parser.add_argument("--no-lighting", action="store_true", help="Skip generating the VENUE lighting track")
    parser.add_argument("--stems", action="store_true", help="Separate drums/bass/vocals/other via Demucs first, and chart off the isolated tracks instead of the full mix (slower, needs torch+demucs, notably less arbitrary-feeling notes)")
    parser.add_argument("--ai-pitch", action="store_true", help="Assign frets from real CREPE-detected pitch instead of spectral-brightness heuristic (slower, needs torch+torchcrepe, much less arbitrary-feeling fret choices)")
    parser.add_argument("--lyrics", default=None, help="Path to a lyrics file (.lrc with [mm:ss.xx] timestamps, or plain text)")
    parser.add_argument("--output", default=None, help="Output folder name (default: '<Artist> - <Song>')")
    args = parser.parse_args()

    folder_name = generate_chart(args.audio, vars(args))

    print(f"\nDone! Copy the '{folder_name}' folder into YARG's Songs folder and refresh the library.")


if __name__ == "__main__":
    main()