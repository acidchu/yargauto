#!/usr/bin/env python3
"""
Basic Tkinter GUI for v1.py's Clone Hero / YARG auto-chart generator.

Pick an audio file, review/override the auto-read metadata, tweak a few
options, and click Generate -- runs the same pipeline as v1.py on the
command line, just with a form instead of flags and a log box instead of
stdout. No extra dependencies: tkinter ships with Python.

Run:
    python gui.py
"""

import os
import queue
import threading
import tkinter as tk
from tkinter import ttk, filedialog, messagebox

import v1

AUDIO_FILETYPES = [
    ("Audio files", "*.mp3 *.wav *.ogg *.flac *.opus *.m4a *.mp4 *.aac"),
    ("All files", "*.*"),
]
LYRICS_FILETYPES = [("Lyrics", "*.lrc *.txt"), ("All files", "*.*")]
COVER_THUMB_SIZE = 96

# Windows gives worker threads a much smaller default stack than the main
# thread. librosa's beat/onset detection leans on numba-JIT'd code, and
# compiling + running that off the main thread can blow the default stack
# (crashes the whole process with no traceback -- STATUS_STACK_OVERFLOW,
# 0xC00000FD) on anything but the shortest test clips. Bumping it here
# applies to every thread this process creates from now on.
threading.stack_size(64 * 1024 * 1024)  # 64 MB


class AutoChartGUI(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("AutoChart")
        self.geometry("640x680")
        self.minsize(560, 560)

        self.audio_path = tk.StringVar()
        self.name_var = tk.StringVar()
        self.artist_var = tk.StringVar()
        self.album_var = tk.StringVar()
        self.genre_var = tk.StringVar()
        self.year_var = tk.StringVar()
        self.charter_var = tk.StringVar(value="AutoChart")
        self.lyrics_path = tk.StringVar()
        self.output_dir = tk.StringVar()
        self.bpm_var = tk.StringVar()

        self.all_diff_var = tk.BooleanVar(value=False)
        self.no_chords_var = tk.BooleanVar(value=False)
        self.no_lighting_var = tk.BooleanVar(value=False)
        self.no_cover_var = tk.BooleanVar(value=False)
        self.stems_var = tk.BooleanVar(value=True)
        self.ai_pitch_var = tk.BooleanVar(value=True)

        self.file_meta = {}
        self.cover_photo = None  # keep a reference so PhotoImage isn't GC'd
        self.last_output_folder = None
        self.worker = None
        self.log_queue = queue.Queue()

        self._build_ui()
        self.after(100, self._poll_log_queue)

    # ------------------------------------------------------------- layout --

    def _build_ui(self):
        pad = {"padx": 8, "pady": 4}

        file_frame = ttk.Frame(self)
        file_frame.pack(fill="x", **pad)
        ttk.Label(file_frame, text="Audio file:").pack(side="left")
        ttk.Entry(file_frame, textvariable=self.audio_path).pack(side="left", fill="x", expand=True, padx=6)
        ttk.Button(file_frame, text="Browse...", command=self._pick_audio).pack(side="left")

        meta_frame = ttk.LabelFrame(self, text="Metadata (auto-filled from file tags, editable)")
        meta_frame.pack(fill="x", **pad)

        fields = ttk.Frame(meta_frame)
        fields.pack(side="left", fill="x", expand=True)
        self._add_field(fields, "Name", self.name_var, 0)
        self._add_field(fields, "Artist", self.artist_var, 1)
        self._add_field(fields, "Album", self.album_var, 2)
        self._add_field(fields, "Genre", self.genre_var, 3)
        self._add_field(fields, "Year", self.year_var, 4)
        self._add_field(fields, "Charter", self.charter_var, 5)

        self.cover_label = ttk.Label(meta_frame, text="(no cover art)", width=16, anchor="center", justify="center")
        self.cover_label.pack(side="right", padx=10, pady=6)

        opts_frame = ttk.LabelFrame(self, text="Options")
        opts_frame.pack(fill="x", **pad)
        ttk.Checkbutton(opts_frame, text="All difficulties (Hard/Medium/Easy)", variable=self.all_diff_var).grid(row=0, column=0, sticky="w", padx=6, pady=2)
        ttk.Checkbutton(opts_frame, text="No auto-chords", variable=self.no_chords_var).grid(row=1, column=0, sticky="w", padx=6, pady=2)
        ttk.Checkbutton(opts_frame, text="No venue lighting", variable=self.no_lighting_var).grid(row=0, column=1, sticky="w", padx=6, pady=2)
        ttk.Checkbutton(opts_frame, text="Don't extract cover art", variable=self.no_cover_var).grid(row=1, column=1, sticky="w", padx=6, pady=2)
        ttk.Checkbutton(
            opts_frame, text="Separate stems for note accuracy (drums/bass/vocals -- slower)",
            variable=self.stems_var,
        ).grid(row=2, column=0, columnspan=2, sticky="w", padx=6, pady=2)
        ttk.Checkbutton(
            opts_frame, text="AI pitch detection for fret accuracy (CREPE -- slower)",
            variable=self.ai_pitch_var,
        ).grid(row=3, column=0, columnspan=2, sticky="w", padx=6, pady=2)
        ttk.Label(opts_frame, text="Fixed BPM (optional):").grid(row=4, column=0, sticky="w", padx=6, pady=2)
        ttk.Entry(opts_frame, textvariable=self.bpm_var, width=10).grid(row=4, column=1, sticky="w", padx=6, pady=2)

        lyrics_frame = ttk.Frame(self)
        lyrics_frame.pack(fill="x", **pad)
        ttk.Label(lyrics_frame, text="Lyrics file (optional):").pack(side="left")
        ttk.Entry(lyrics_frame, textvariable=self.lyrics_path).pack(side="left", fill="x", expand=True, padx=6)
        ttk.Button(lyrics_frame, text="Browse...", command=self._pick_lyrics).pack(side="left")

        out_frame = ttk.Frame(self)
        out_frame.pack(fill="x", **pad)
        ttk.Label(out_frame, text="Output folder (optional):").pack(side="left")
        ttk.Entry(out_frame, textvariable=self.output_dir).pack(side="left", fill="x", expand=True, padx=6)
        ttk.Button(out_frame, text="Browse...", command=self._pick_output).pack(side="left")

        action_frame = ttk.Frame(self)
        action_frame.pack(fill="x", **pad)
        self.generate_btn = ttk.Button(action_frame, text="Generate Chart", command=self._on_generate)
        self.generate_btn.pack(side="left")
        self.open_folder_btn = ttk.Button(action_frame, text="Open Output Folder", command=self._open_output_folder, state="disabled")
        self.open_folder_btn.pack(side="left", padx=6)

        self.progress = ttk.Progressbar(self, mode="indeterminate")
        self.progress.pack(fill="x", **pad)

        log_frame = ttk.LabelFrame(self, text="Log")
        log_frame.pack(fill="both", expand=True, **pad)
        self.log_text = tk.Text(log_frame, height=12, state="disabled", wrap="word")
        self.log_text.pack(fill="both", expand=True)

    def _add_field(self, parent, label, var, row):
        ttk.Label(parent, text=label + ":").grid(row=row, column=0, sticky="w", padx=6, pady=2)
        ttk.Entry(parent, textvariable=var, width=40).grid(row=row, column=1, sticky="we", padx=6, pady=2)
        parent.columnconfigure(1, weight=1)

    # -------------------------------------------------------------- events --

    def _pick_audio(self):
        path = filedialog.askopenfilename(title="Select audio file", filetypes=AUDIO_FILETYPES)
        if path:
            self.audio_path.set(path)
            self._load_metadata(path)

    def _pick_lyrics(self):
        path = filedialog.askopenfilename(title="Select lyrics file", filetypes=LYRICS_FILETYPES)
        if path:
            self.lyrics_path.set(path)

    def _pick_output(self):
        path = filedialog.askdirectory(title="Select output folder")
        if path:
            self.output_dir.set(path)

    def _load_metadata(self, path):
        try:
            meta = v1.extract_metadata(path)
        except Exception as e:
            meta = {}
            self._log(f"Couldn't read tags: {e}")
        self.file_meta = meta

        self.name_var.set(meta.get("title") or os.path.splitext(os.path.basename(path))[0])
        self.artist_var.set(meta.get("artist") or "")
        self.album_var.set(meta.get("album") or "")
        self.genre_var.set(meta.get("genre") or "")
        self.year_var.set(meta.get("year") or "")

        self.cover_photo = None
        cover = meta.get("cover")
        if not cover:
            self.cover_label.configure(image="", text="(no cover art)")
            return
        data, mime = cover
        try:
            img = tk.PhotoImage(data=data)
            factor = max(1, round(max(img.width(), img.height()) / COVER_THUMB_SIZE))
            if factor > 1:
                img = img.subsample(factor, factor)
            self.cover_photo = img
            self.cover_label.configure(image=img, text="")
        except tk.TclError:
            # tkinter's built-in PhotoImage only decodes PNG/GIF/PGM/PPM -- a
            # JPEG cover (the common case for MP3/ID3) has no in-window
            # preview without an extra dependency like Pillow, but it's
            # still detected and will still be written out as album.jpg.
            self.cover_label.configure(image="", text=f"Cover art found\n({mime}, no preview)")

    def _log(self, msg):
        self.log_queue.put(msg)

    def _poll_log_queue(self):
        drained = False
        while True:
            try:
                msg = self.log_queue.get_nowait()
            except queue.Empty:
                break
            self.log_text.configure(state="normal")
            self.log_text.insert("end", msg + "\n")
            drained = True
        if drained:
            self.log_text.see("end")
            self.log_text.configure(state="disabled")
        self.after(100, self._poll_log_queue)

    def _on_generate(self):
        if self.worker and self.worker.is_alive():
            return
        audio = self.audio_path.get().strip()
        if not audio:
            messagebox.showerror("AutoChart", "Pick an audio file first.")
            return
        if not os.path.isfile(audio):
            messagebox.showerror("AutoChart", f"File not found:\n{audio}")
            return

        bpm_text = self.bpm_var.get().strip()
        bpm = None
        if bpm_text:
            try:
                bpm = float(bpm_text)
            except ValueError:
                messagebox.showerror("AutoChart", "BPM must be a number.")
                return

        params = {
            "name": self.name_var.get().strip() or None,
            "artist": self.artist_var.get().strip() or None,
            "album": self.album_var.get().strip() or None,
            "genre": self.genre_var.get().strip() or None,
            "year": self.year_var.get().strip() or None,
            "charter": self.charter_var.get().strip() or "AutoChart",
            "bpm": bpm,
            "all_difficulties": self.all_diff_var.get(),
            "no_chords": self.no_chords_var.get(),
            "no_lighting": self.no_lighting_var.get(),
            "no_cover": self.no_cover_var.get(),
            "stems": self.stems_var.get(),
            "ai_pitch": self.ai_pitch_var.get(),
            "lyrics": self.lyrics_path.get().strip() or None,
            "output": self.output_dir.get().strip() or None,
        }

        self.generate_btn.configure(state="disabled")
        self.open_folder_btn.configure(state="disabled")
        self.progress.start(12)
        self.log_text.configure(state="normal")
        self.log_text.delete("1.0", "end")
        self.log_text.configure(state="disabled")

        self.worker = threading.Thread(target=self._run_pipeline, args=(audio, params), daemon=True)
        self.worker.start()

    def _run_pipeline(self, audio, params):
        try:
            folder = v1.generate_chart(audio, params, log=self._log)
            self.last_output_folder = os.path.abspath(folder)
            self._log(f"\nDone! Output: {self.last_output_folder}")
            self.after(0, lambda: self.open_folder_btn.configure(state="normal"))
        except Exception as e:
            self._log(f"\nERROR: {e}")
            self.after(0, lambda err=e: messagebox.showerror("AutoChart", str(err)))
        finally:
            self.after(0, self.progress.stop)
            self.after(0, lambda: self.generate_btn.configure(state="normal"))

    def _open_output_folder(self):
        if self.last_output_folder and os.path.isdir(self.last_output_folder):
            os.startfile(self.last_output_folder)


def main():
    app = AutoChartGUI()
    app.mainloop()


if __name__ == "__main__":
    main()
