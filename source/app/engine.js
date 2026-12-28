/* ===== YARG Auto Charter engine: analysis, tempo, chart generation, file writers ===== */
(function (G) {
  'use strict';
  const RES = 192;
  const DIFFS = [
    { id: 0, name: 'Easy', key: 'Easy', K: 3, g: 192, tol: 0.3 },
    { id: 1, name: 'Medium', key: 'Medium', K: 4, g: 96, tol: 0.4 },
    { id: 2, name: 'Hard', key: 'Hard', K: 5, g: 96, tol: 0.4 },
    { id: 3, name: 'Expert', key: 'Expert', K: 5, g: 48, tol: 0.5 },
  ];
  const TRACK_SUFFIX = { guitar: 'Single', bass: 'DoubleBass', drums: 'Drums' };

  const tick = () => new Promise((r) => setTimeout(r, 0));

  /* ---------- FFT (radix-2, in place) ---------- */
  function makeFFT(n) {
    const levels = Math.round(Math.log2(n));
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) { let x = i, r = 0; for (let b = 0; b < levels; b++) { r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
    return function fft(re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = -re[l] * sin[k] + im[l] * cos[k];
            re[l] = re[j] - tre; im[l] = im[j] - tim; re[j] += tre; im[j] += tim;
          }
        }
      }
    };
  }

  /* ---------- Feature extraction ---------- */
  async function analyze(y, sr, onProgress) {
    const N = 2048, hop = 256, nb = N / 2 + 1;
    const nF = Math.max(0, Math.floor((y.length - N) / hop) + 1);
    const win = new Float64Array(N);
    let wsum = 0;
    for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); wsum += win[i]; }
    const binHz = sr / N;
    const bi = (hz) => Math.max(0, Math.min(nb - 1, Math.round(hz / binHz)));
    const mask = new Uint8Array(nb);
    const setMask = (lo, hi, bit) => { for (let k = bi(lo); k <= bi(hi); k++) mask[k] |= bit; };
    setMask(30, 150, 1);      // kick
    setMask(1200, 5000, 2);   // snare
    setMask(6000, 10500, 4);  // hats
    setMask(40, 300, 8);      // bass
    setMask(110, 450, 16);    // toms (body of the drum, above the kick)
    const mel0 = bi(150), mel1 = bi(2500), bas0 = bi(40), bas1 = bi(300);
    const log2f = new Float64Array(nb);
    for (let k = 1; k < nb; k++) log2f[k] = Math.log2(k * binHz);

    const A = () => new Float32Array(nF);
    const F = {
      sr, hop, N, nF, fps: sr / hop, t0: N / 2 / sr + 0.015, dur: y.length / sr,
      flux: A(), fKick: A(), fSnare: A(), fHat: A(), fBass: A(), fTom: A(), tomCent: A(),
      eMel: A(), domMel: A(), centMel: A(), domBass: A(), centBass: A(), rmsDb: A(),
      fTonal: A(), tonPitch: A(), tonStr: A(), dCent: A(), chroma: new Float32Array(nF * 12),
    };
    // tonal (pitched) part of the spectrum: each bin minus the local average around it, which drops
    // broadband drum hits and keeps the peaks of notes; used for melody onsets, pitch and chroma
    const ton0 = bi(80), ton1 = bi(3500), on0 = bi(180), pit0 = bi(150), pit1 = bi(1500), HW = 6;
    const pc = new Int8Array(nb).fill(-1);
    for (let k = ton0; k <= bi(2000); k++) pc[k] = ((Math.round(12 * Math.log2((k * binHz) / 440) + 69) % 12) + 12) % 12;
    const mags = new Float64Array(nb), cs = new Float64Array(nb + 1), tprev = new Float32Array(nb);
    const fft = makeFFT(N);
    const re = new Float64Array(N), im = new Float64Array(N);
    const prev = new Float32Array(nb);
    for (let f = 0; f < nF; f++) {
      const off = f * hop;
      let sq = 0;
      for (let i = 0; i < N; i++) {
        const v = y[off + i];
        re[i] = v * win[i]; im[i] = 0;
        if (i >= 512 && i < 1536) sq += v * v;
      }
      fft(re, im);
      let fl = 0, fk = 0, fs = 0, fh = 0, fb = 0, ft = 0, ftw = 0, dw = 0, dws = 0;
      let em = 0, emw = 0, mmax = -1, mk = mel0, eb = 0, ebw = 0, bmax = -1, bk = bas0;
      for (let k = 0; k < nb; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / wsum;
        mags[k] = mag;
        const lm = Math.log1p(100 * mag);
        if (f > 0) {
          const d = lm - prev[k];
          if (d > 0) {
            fl += d;
            if (k >= mel0 && k <= bi(2000)) { dw += d; dws += d * log2f[k]; }
            const m = mask[k];
            if (m) { if (m & 1) fk += d; if (m & 2) fs += d; if (m & 4) fh += d; if (m & 8) fb += d; if (m & 16) { ft += d; ftw += d * log2f[k]; } }
          }
        }
        prev[k] = lm;
        if (k >= mel0 && k <= mel1) { em += mag; emw += mag * log2f[k]; if (mag > mmax) { mmax = mag; mk = k; } }
        if (k >= bas0 && k <= bas1) { eb += mag; ebw += mag * log2f[k]; if (mag > bmax) { bmax = mag; bk = k; } }
      }
      for (let k = 0; k < nb; k++) cs[k + 1] = cs[k] + mags[k];
      let tf = 0, tmax = 0, tk = -1;
      const crow = f * 12;
      for (let k = ton0; k <= ton1; k++) {
        const lo = Math.max(0, k - HW), hi = Math.min(nb, k + HW + 1);
        const local = (cs[hi] - cs[lo] - mags[k]) / (hi - lo - 1);
        const tv = Math.max(0, mags[k] - 1.4 * local);
        const lt = Math.log1p(100 * tv);
        if (f > 0 && k >= on0) { const d = lt - tprev[k]; if (d > 0) tf += d; }
        tprev[k] = lt;
        if (pc[k] >= 0) F.chroma[crow + pc[k]] += tv;
        if (k >= pit0 && k <= pit1 && tv > tmax && mags[k] >= mags[k - 1] && mags[k] >= mags[k + 1]) { tmax = tv; tk = k; }
      }
      F.fTonal[f] = tf;
      F.dCent[f] = dw > 1e-9 ? 12 * (dws / dw - Math.log2(440)) + 69 : 0;
      F.tonStr[f] = tmax;
      if (tk > 0) {
        // parabolic interpolation of the peak on log magnitude for sub-bin pitch
        const a = Math.log(mags[tk - 1] + 1e-12), b = Math.log(mags[tk] + 1e-12), c = Math.log(mags[tk + 1] + 1e-12);
        const den = a - 2 * b + c, off = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
        F.tonPitch[f] = 12 * Math.log2(((tk + off) * binHz) / 440) + 69;
      } else F.tonPitch[f] = 0;
      F.flux[f] = fl; F.fKick[f] = fk; F.fSnare[f] = fs; F.fHat[f] = fh; F.fBass[f] = fb; F.fTom[f] = ft; F.tomCent[f] = ft > 1e-9 ? ftw / ft : 0;
      F.eMel[f] = em; F.centMel[f] = em > 0 ? emw / em : 0; F.domMel[f] = log2f[mk];
      F.centBass[f] = eb > 0 ? ebw / eb : 0; F.domBass[f] = log2f[bk];
      F.rmsDb[f] = 20 * Math.log10(Math.sqrt(sq / 1024) + 1e-9);
      if (f % 400 === 0) { onProgress && onProgress(f / nF); await tick(); }
    }
    for (const key of ['flux', 'fKick', 'fSnare', 'fHat', 'fBass', 'fTonal', 'fTom']) {
      const a = F[key]; let mx = 1e-9;
      for (let i = 0; i < nF; i++) if (a[i] > mx) mx = a[i];
      for (let i = 0; i < nF; i++) a[i] /= mx;
    }
    onProgress && onProgress(1);
    return F;
  }

  /* ---------- helpers ---------- */
  function movingAvg(a, w) {
    const n = a.length, out = new Float32Array(n), h = Math.floor(w / 2);
    const cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + a[i];
    for (let i = 0; i < n; i++) { const lo = Math.max(0, i - h), hi = Math.min(n, i + h + 1); out[i] = (cs[hi] - cs[lo]) / (hi - lo); }
    return out;
  }
  function percentile(arr, q) {
    if (!arr.length) return 0;
    const s = Array.from(arr).sort((a, b) => a - b);
    const pos = (Math.max(0, Math.min(100, q)) / 100) * (s.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }
  function medianAt(a, i0, i1) {
    i0 = Math.max(0, i0); i1 = Math.min(a.length, Math.max(i0 + 1, i1));
    const s = Array.from(a.subarray(i0, i1)).sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)];
  }
  function slidingMedian(a, w) {
    const n = a.length, out = new Float32Array(n), h = Math.floor(w / 2);
    const buf = [];
    // simple insertion-maintained window
    const ins = (v) => { let lo = 0, hi = buf.length; while (lo < hi) { const m = (lo + hi) >> 1; if (buf[m] < v) lo = m + 1; else hi = m; } buf.splice(lo, 0, v); };
    const del = (v) => { let lo = 0, hi = buf.length; while (lo < hi) { const m = (lo + hi) >> 1; if (buf[m] < v) lo = m + 1; else hi = m; } buf.splice(lo, 1); };
    for (let i = 0; i < Math.min(n, h + 1); i++) ins(a[i]);
    for (let i = 0; i < n; i++) {
      out[i] = buf[Math.floor(buf.length / 2)];
      const add = i + h + 1, rem = i - h;
      if (add < n) ins(a[add]);
      if (rem >= 0) del(a[rem]);
    }
    return out;
  }
  function pickPeaks(a, fps, delta, minDistSec) {
    const thr = slidingMedian(a, Math.floor(fps * 0.5));
    const cand = [];
    for (let i = 1; i < a.length - 1; i++) {
      if (a[i] > a[i - 1] && a[i] >= a[i + 1] && a[i] > thr[i] + delta) cand.push(i);
    }
    cand.sort((x, y) => a[y] - a[x]);
    const dist = Math.max(1, Math.round(fps * minDistSec));
    const taken = new Uint8Array(a.length);
    const out = [];
    for (const i of cand) {
      let ok = true;
      for (let j = Math.max(0, i - dist + 1); j < Math.min(a.length, i + dist); j++) if (taken[j]) { ok = false; break; }
      if (ok) { taken[i] = 1; out.push(i); }
    }
    return out.sort((x, y) => x - y);
  }

  /* ---------- Tempo, phase and downbeat ---------- */
  function detectTempo(F, opts = {}) {
    const { fps, t0, nF } = F;
    const avg = movingAvg(F.flux, Math.floor(fps));
    const env = new Float32Array(nF);
    for (let i = 0; i < nF; i++) env[i] = Math.max(0, F.flux[i] - avg[i]);
    const tEnd = t0 + (nF - 1) / fps;

    const gridScore = (bpm, phase) => {
      const period = 60 / bpm;
      let s = 0, c = 0;
      for (let t = phase; t < tEnd; t += period) {
        const i = Math.round((t - t0) * fps);
        if (i >= 0 && i < nF) { s += env[i]; c++; }
      }
      return c ? s / c : 0;
    };
    const bestPhase = (bpm, step) => {
      const period = 60 / bpm;
      let best = -1, bp = 0;
      for (let ph = 0; ph < period; ph += step) { const sc = gridScore(bpm, ph); if (sc > best) { best = sc; bp = ph; } }
      return [best, bp];
    };

    let candidates = [];
    let coarse;
    if (opts.bpm) {
      coarse = opts.bpm;
    } else {
      const maxLag = Math.ceil(((60 * fps) / 70) * 4) + 2;
      const ac = new Float64Array(maxLag + 2);
      for (let lag = 0; lag < ac.length; lag++) {
        let s = 0;
        for (let i = 0; i + lag < nF; i++) s += env[i] * env[i + lag];
        ac[lag] = s;
      }
      const scored = [];
      for (let bpm = 70; bpm <= 180.0001; bpm += 0.05) {
        const lag = (60 * fps) / bpm;
        let sc = 0;
        for (const k of [1, 2, 4]) {
          const L = lag * k, i = Math.floor(L);
          if (i + 1 < ac.length) { const fr = L - i; sc += (1 - fr) * ac[i] + fr * ac[i + 1]; }
        }
        scored.push([sc, bpm]);
      }
      scored.sort((a, b) => b[0] - a[0]);
      coarse = scored[0][1];
      for (const [, b] of scored) {
        if (candidates.every((c) => Math.abs(c - b) > 3)) candidates.push(Math.round(b * 10) / 10);
        if (candidates.length >= 4) break;
      }
    }

    let bpm, phase, score;
    if (opts.bpm) {
      bpm = opts.bpm;
      [score, phase] = bestPhase(bpm, 0.002);
    } else {
      let best = [-1, 0, 0];
      for (let b = coarse - 1.5; b <= coarse + 1.5; b += 0.01) {
        const [sc, ph] = bestPhase(b, 0.005);
        if (sc > best[0]) best = [sc, b, ph];
      }
      [score, bpm, phase] = best;
      const r = Math.round(bpm);
      if (Math.abs(bpm - r) < 0.05) bpm = r;
      else bpm = Math.round(bpm * 100) / 100;
      // charters mostly write tempos between 100 and 200 BPM, so pick that octave of the beat
      while (bpm < 100) bpm *= 2;
      while (bpm >= 200) bpm /= 2;
      [score, phase] = bestPhase(bpm, 0.002);
    }
    const period = 60 / bpm;
    const offScore = gridScore(bpm, phase + period / 2);

    // Downbeat: which of the 4 beat positions carries the most kick energy (plus backbeat snare)
    const at = (arr, t) => { const i = Math.round((t - t0) * fps); return i >= 0 && i < nF ? arr[i] : 0; };
    let bestJ = 0, bestS = -1;
    for (let j = 0; j < 4; j++) {
      let s = 0;
      for (let k = 0; phase + k * period < tEnd; k++) {
        const t = phase + k * period, pos = (((k - j) % 4) + 4) % 4;
        if (pos === 0) s += at(F.fKick, t) * 1.0;
        else if (pos === 2) s += at(F.fKick, t) * 0.35;
        else s += at(F.fSnare, t) * 0.5;
      }
      if (s > bestS) { bestS = s; bestJ = j; }
    }
    return { bpm, phase, downbeat: bestJ, confidence: offScore > 0 ? score / offScore : 9, candidates };
  }

  /* ---------- Steady-tempo beat grid ---------- */
  function steadyBeats(T, nudgeMs, dur) {
    const bpmR = Math.round(T.bpm * 1000) / 1000;
    const p = 60 / bpmR;
    const shift = (nudgeMs || 0) / 1000;
    const ph = (((T.phase + shift) % p) + p) % p;
    const beats = [];
    for (let t = ph; t < dur + 8 * p; t += p) beats.push(t);
    const db0 = T.phase + shift + T.downbeat * p;
    const j = ((Math.round((db0 - ph) / p) % 4) + 4) % 4;
    const downs = [];
    for (let k = j; k < beats.length; k += 4) downs.push(k);
    return { beats, downs };
  }

  /* ---------- Variable tempo: local tempo curve (Viterbi), beat tracking (dynamic programming), smoothing ---------- */
  function onsetEnv(F) {
    const avg = movingAvg(F.flux, Math.floor(F.fps));
    const env = new Float32Array(F.nF);
    for (let i = 0; i < F.nF; i++) env[i] = Math.max(0, F.flux[i] - avg[i]);
    return env;
  }
  function localTempo(F, env, T) {
    const fps = F.fps, n = env.length;
    const win = Math.round(10 * fps), hop = Math.round(fps);
    const lo = 40, hi = 260;
    const states = [];
    for (let b = lo; b <= hi; b *= 1.005) states.push(b);
    const S = states.length;
    const maxLag = Math.ceil(((60 * fps) / lo) * 4) + 2;
    const obs = [], centers = [];
    const ac = new Float64Array(maxLag + 2);
    for (let start = 0; start + win / 2 < n || !obs.length; start += hop) {
      const end = Math.min(n, start + win), len = end - start;
      for (let lag = 0; lag < ac.length; lag++) {
        let s = 0;
        for (let i = start; i + lag < end; i++) s += env[i] * env[i + lag];
        ac[lag] = len - lag > 0 ? s / (len - lag) : 0;
      }
      const row = new Float64Array(S);
      let mx = 1e-12;
      for (let s = 0; s < S; s++) {
        const L = (60 * fps) / states[s];
        let v = 0;
        for (const k of [1, 2, 4]) {
          const x = L * k, i = Math.floor(x);
          if (i + 1 < ac.length) { const fr = x - i; v += (1 - fr) * ac[i] + fr * ac[i + 1]; }
        }
        row[s] = v; if (v > mx) mx = v;
      }
      for (let s = 0; s < S; s++) row[s] /= mx;
      obs.push(row);
      centers.push(F.t0 + (start + len / 2) / fps);
      if (end >= n) break;
    }
    // Pick the song's tempo octave once: fold each window's best tempo into one octave and take the median.
    // The fold octave is centred on the whole-song estimate when that estimate is trustworthy.
    const fc = T ? T.bpm : 120;
    const fLo = fc / Math.SQRT2, fHi = fc * Math.SQRT2;
    const folded = obs.map((row) => {
      let bi = 0; for (let s = 1; s < S; s++) if (row[s] > row[bi]) bi = s;
      let b = states[bi]; while (b < fLo) b *= 2; while (b >= fHi) b /= 2; return b;
    }).sort((a, b) => a - b);
    const c0 = folded[folded.length >> 1];
    const s0 = states.findIndex((b) => b >= c0 / 1.5), s1 = states.findIndex((b) => b > c0 * 1.5);
    const a0 = Math.max(0, s0), a1 = s1 < 0 ? S : s1;
    // Viterbi inside that band: small moves cost a little, a jump anywhere in the band costs a fixed amount
    const JUMP = 2.5;
    let dp = new Float64Array(S).fill(-Infinity), back = [];
    for (let s = a0; s < a1; s++) dp[s] = Math.log(obs[0][s] + 0.05);
    for (let w = 1; w < obs.length; w++) {
      const nd = new Float64Array(S).fill(-Infinity), bk = new Int32Array(S);
      let gBest = -Infinity, gIdx = a0;
      for (let s = a0; s < a1; s++) if (dp[s] > gBest) { gBest = dp[s]; gIdx = s; }
      for (let s = a0; s < a1; s++) {
        let best = gBest - JUMP, bi = gIdx;
        for (let d = -8; d <= 8; d++) {
          const q = s + d; if (q < a0 || q >= a1) continue;
          const v = dp[q] - 0.08 * Math.abs(d);
          if (v > best) { best = v; bi = q; }
        }
        nd[s] = best + Math.log(obs[w][s] + 0.05); bk[s] = bi;
      }
      dp = nd; back.push(bk);
    }
    let s = a0; for (let q = a0; q < a1; q++) if (dp[q] > dp[s]) s = q;
    const W = obs.length, path = new Array(W); path[W - 1] = s;
    for (let w = W - 1; w > 0; w--) { s = back[w - 1][s]; path[w - 1] = s; }
    return { times: centers, bpms: path.map((q) => states[q]), center: c0 };
  }
  function dpBeats(F, env, curve) {
    const n = env.length, fps = F.fps;
    let mean = 0; for (let i = 0; i < n; i++) mean += env[i]; mean /= n;
    let sd = 0; for (let i = 0; i < n; i++) sd += (env[i] - mean) ** 2; sd = Math.sqrt(sd / n) || 1;
    const loc = new Float64Array(n);
    for (let i = 0; i < n; i++) loc[i] = (0.25 * (env[i - 1] || 0) + 0.5 * env[i] + 0.25 * (env[i + 1] || 0)) / sd;
    // period (in frames) for every frame, interpolated from the tempo curve
    const per = new Float64Array(n);
    let w = 0;
    for (let i = 0; i < n; i++) {
      const t = F.t0 + i / fps;
      while (w + 1 < curve.times.length && curve.times[w + 1] < t) w++;
      let bpm;
      if (t <= curve.times[0]) bpm = curve.bpms[0];
      else if (w + 1 >= curve.times.length) bpm = curve.bpms[curve.bpms.length - 1];
      else { const a = curve.times[w], b = curve.times[w + 1], f = (t - a) / (b - a); bpm = curve.bpms[w] * (1 - f) + curve.bpms[w + 1] * f; }
      per[i] = (60 * fps) / bpm;
    }
    const cum = new Float64Array(n), back = new Int32Array(n).fill(-1);
    for (let t = 0; t < n; t++) {
      const p = per[t], lo = Math.max(0, t - Math.round(2 * p)), hi = t - Math.round(p / 2);
      let best = -Infinity, bi = -1;
      for (let tau = lo; tau <= hi; tau++) {
        const r = Math.log((t - tau) / p);
        const v = cum[tau] - 100 * r * r;
        if (v > best) { best = v; bi = tau; }
      }
      cum[t] = loc[t] + (bi >= 0 ? best : 0); back[t] = bi;
    }
    let t = n - 1, bestEnd = -Infinity;
    for (let i = Math.max(0, n - Math.round(per[n - 1])); i < n; i++) if (cum[i] > bestEnd) { bestEnd = cum[i]; t = i; }
    const frames = [];
    while (t >= 0) { frames.push(t); t = back[t]; }
    frames.reverse();
    return frames.map((f) => F.t0 + f / fps);
  }
  // Piecewise-constant tempo fit: split the beat sequence where the tempo really changes
  function smoothBeats(bt, str) {
    const n = bt.length;
    if (n < 8) return bt.slice();
    const LAMBDA = 3.6e-3, MINL = 4, MAXL = 256;
    const best = new Float64Array(n).fill(Infinity), from = new Int32Array(n).fill(-1);
    const fitA = new Float64Array(n), fitC = new Float64Array(n);
    for (let j = MINL - 1; j < n; j++) {
      let Sx = 0, Sxx = 0, Sy = 0, Sxy = 0, Syy = 0;
      for (let i = j; i >= Math.max(0, j - MAXL + 1); i--) {
        const x = i - j, y = bt[i] - bt[j];
        Sx += x; Sxx += x * x; Sy += y; Sxy += x * y; Syy += y * y;
        const L = j - i + 1;
        if (L < MINL) continue;
        const prev = i === 0 ? 0 : best[i - 1];
        if (!isFinite(prev)) continue;
        const den = L * Sxx - Sx * Sx;
        const c = (L * Sxy - Sx * Sy) / den, a = (Sy - c * Sx) / L;
        const sse = Math.max(0, Syy - a * Sy - c * Sxy);
        const cost = prev + sse + LAMBDA;
        if (cost < best[j]) { best[j] = cost; from[j] = i; fitA[j] = a + bt[j]; fitC[j] = c; }
      }
    }
    const out = new Array(n);
    let j = n - 1;
    if (!isFinite(best[j])) return bt.slice();
    while (j >= 0) {
      const i = from[j];
      for (let k = i; k <= j; k++) out[k] = fitA[j] + fitC[j] * (k - j);
      j = i - 1;
    }
    // short segments at the very start or end (intros, fade-outs) follow their neighbour
    const segs = [];
    { let jj = n - 1; while (jj >= 0) { const ii = from[jj]; segs.unshift([ii, jj]); jj = ii - 1; } }
    if (segs.length > 1) {
      const fit = (i0, i1) => { let Sx = 0, Sxx = 0, Sy = 0, Sxy = 0; const L = i1 - i0 + 1; for (let k = i0; k <= i1; k++) { const x = k - i0, y = out[k]; Sx += x; Sxx += x * x; Sy += y; Sxy += x * y; } const c = (L * Sxy - Sx * Sy) / (L * Sxx - Sx * Sx); return [Sy / L - (c * Sx) / L, c, i0]; };
      const sorted = str ? Array.from(str).sort((a, b) => a - b) : [];
      const med = sorted.length ? sorted[sorted.length >> 1] : 0;
      const weak = (i0, i1) => { if (!str) return true; let s = 0; for (let k = i0; k <= i1; k++) s += str[k]; return s / (i1 - i0 + 1) < 0.5 * med; };
      const [f0, f1] = segs[0];
      if (f1 - f0 + 1 < 16 && weak(f0, f1)) { const [a, c, i0] = fit(segs[1][0], segs[1][1]); for (let k = f0; k <= f1; k++) out[k] = a + c * (k - i0); }
      const [l0, l1] = segs[segs.length - 1];
      if (l1 - l0 + 1 < 16 && weak(l0, l1)) { const p = segs[segs.length - 2]; const [a, c, i0] = fit(p[0], p[1]); for (let k = l0; k <= l1; k++) out[k] = a + c * (k - i0); }
    }
    // keep beats strictly increasing and sane across segment joins
    for (let k = 1; k < n; k++) if (out[k] <= out[k - 1] + 0.1) out[k] = out[k - 1] + Math.max(0.1, bt[k] - bt[k - 1]);
    return out;
  }
  async function trackTempoChanges(F, T, onProgress) {
    const env = onsetEnv(F);
    onProgress && onProgress(0.1); await tick();
    const curve = localTempo(F, env, T);
    onProgress && onProgress(0.5); await tick();
    const raw = dpBeats(F, env, curve);
    onProgress && onProgress(0.9); await tick();
    // two passes: beats far from the first fit are treated as tracking slips and replaced before refitting
    const str = raw.map((t) => { const c = Math.round((t - F.t0) * F.fps); let m = 0; for (let i = c - 2; i <= c + 2; i++) if (i >= 0 && i < env.length && env[i] > m) m = env[i]; return m; });
    let beats = smoothBeats(raw, str);
    const cleaned = raw.map((b, i) => (Math.abs(b - beats[i]) > 0.035 ? beats[i] : b));
    beats = smoothBeats(cleaned, str);
    onProgress && onProgress(1);
    return { beats, curve };
  }
  // Downbeats along an arbitrary beat list; the bar phase may shift where the music clearly says so
  function trackDownbeats(F, beats, allowShifts, penalty, B) {
    B = B || 4;
    const n = beats.length;
    const near = (arr, t) => {
      const c = Math.round((t - F.t0) * F.fps); let m = 0;
      for (let i = c - 2; i <= c + 2; i++) if (i >= 0 && i < F.nF && arr[i] > m) m = arr[i];
      return m;
    };
    const K = beats.map((t) => near(F.fKick, t)), Sn = beats.map((t) => near(F.fSnare, t));
    const score = (k0, k1, j) => {
      let s = 0;
      for (let k = k0; k < k1; k++) {
        const pos = (((k - j) % B) + B) % B;
        s += pos === 0 ? K[k] : B % 2 === 0 && pos === B / 2 ? 0.35 * K[k] : 0.5 * Sn[k];
      }
      return s;
    };
    if (!allowShifts) {
      let bj = 0, bs = -1;
      for (let j = 0; j < B; j++) { const s = score(0, n, j); if (s > bs) { bs = s; bj = j; } }
      const downs = []; for (let k = bj; k < n; k += B) downs.push(k);
      return downs;
    }
    const Wn = 16, H = 4, P = penalty || 3;
    const em = [];
    for (let st = 0; st + Wn <= n || !em.length; st += H) {
      const k1 = Math.min(n, st + Wn), row = Array.from({ length: B }, (_, j) => score(st, k1, j));
      const mx = Math.max(...row), mn = Math.min(...row); em.push(row.map((v) => (mx - mn > 1e-9 ? (v - mn) / (mx - mn) : 0)));
      if (k1 >= n) break;
    }
    let dp = em[0].slice(); const back = [];
    for (let w = 1; w < em.length; w++) {
      const nd = [], bk = [];
      for (let j = 0; j < B; j++) {
        let b = -Infinity, bi = 0;
        for (let q = 0; q < B; q++) { const v = dp[q] - (q === j ? 0 : P); if (v > b) { b = v; bi = q; } }
        nd.push(b + em[w][j]); bk.push(bi);
      }
      dp = nd; back.push(bk);
    }
    let j = dp.indexOf(Math.max(...dp));
    const path = new Array(em.length); path[em.length - 1] = j;
    for (let w = em.length - 1; w > 0; w--) { j = back[w - 1][j]; path[w - 1] = j; }
    const downs = [];
    let last = -99;
    for (let k = 0; k < n; k++) {
      const w = Math.max(0, Math.min(em.length - 1, Math.round((k - Wn / 2) / H)));
      if ((((k - path[w]) % B) + B) % B === 0 && k - last >= 2) { downs.push(k); last = k; }
    }
    return downs;
  }
  function scaleBeats(F, beats, scale) {
    let b = beats.slice();
    let s = scale || 1;
    while (s >= 2 - 1e-9) { const out = []; for (let i = 0; i < b.length; i++) { out.push(b[i]); if (i + 1 < b.length) out.push((b[i] + b[i + 1]) / 2); } b = out; s /= 2; }
    while (s <= 0.5 + 1e-9) { const d = trackDownbeats(F, b, false); const par = (d[0] || 0) % 2; b = b.filter((_, i) => i % 2 === par); s *= 2; }
    return b;
  }

  // Auto tempo mode: use the tempo-following beats when they line up with the music clearly better
  // than one fixed tempo (measured as onset strength on the beats vs. between them).
  function chooseTempoMode(F, T, V) {
    if (!V || !V.beats || V.beats.length < 8) return { mode: 'steady', ratio: 1 };
    const env = onsetEnv(F);
    const at = (t) => { const i = Math.round((t - F.t0) * F.fps); let m = 0; for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < F.nF && env[k] > m) m = env[k]; return m; };
    const score = (beats) => {
      let on = 0, off = 0;
      for (let i = 0; i + 1 < beats.length; i++) { const a = beats[i], b = beats[i + 1]; on += at(a); off += (at((a + b) / 2) + at(a * 0.75 + b * 0.25) + at(a * 0.25 + b * 0.75)) / 3; }
      return on / (off + 1e-9);
    };
    const p = 60 / T.bpm, sb = [];
    for (let t = T.phase; t < F.dur; t += p) sb.push(t);
    const ratio = score(V.beats) / score(sb);
    return { mode: ratio >= 1.35 ? 'changing' : 'steady', ratio };
  }

  /* ---------- Timing map from a beat list (no audio padding needed) ---------- */
  function timingFromBeats(beatsIn, downsIn, dur, B) {
    B = B || 4;
    let beats = beatsIn, downs = downsIn;
    // drop beats too close to the start; tick 0..RES is a lead-in beat that ends on the first real beat
    let s = 0;
    while (s < beats.length - 2 && beats[s] < 0.5 * (beats[s + 1] - beats[s])) s++;
    const used = beats.slice(s);
    const dset = downs.map((k) => k - s).filter((k) => k >= 0);
    // one tempo per beat interval (the beats are already smoothed into constant-tempo stretches); write only real changes
    const tempos = [];
    let cur = null;
    for (let q = 0; q < used.length; q++) {
      const dt = q === 0 ? used[0] : used[q] - used[q - 1];
      const bpm = Math.max(10, Math.min(1000, Math.round((60 / dt) * 1000) / 1000));
      if (cur === null || Math.abs(bpm - cur) > 0.01) { tempos.push({ tick: RES * q, bpm }); cur = bpm; }
    }
    // drop redundant events
    const tp = tempos.filter((e, i) => i === 0 || e.bpm !== tempos[i - 1].bpm);
    const starts = [0];
    for (const t of tp) t.time = 0;
    for (let i = 1; i < tp.length; i++) tp[i].time = tp[i - 1].time + ((tp[i].tick - tp[i - 1].tick) / RES) * (60 / tp[i - 1].bpm);
    const tOf = (tk) => {
      let i = tp.length - 1; while (i > 0 && tp[i].tick > tk) i--;
      return tp[i].time + ((tk - tp[i].tick) / RES) * (60 / tp[i].bpm);
    };
    const tickOf = (t) => {
      let i = tp.length - 1; while (i > 0 && tp[i].time > t) i--;
      return tp[i].tick + ((t - tp[i].time) / (60 / tp[i].bpm)) * RES;
    };
    const endTick = Math.ceil(tickOf(dur));
    // measures: lead-in measure from tick 0 to the first downbeat, then downbeat to downbeat
    for (const k of dset) { const t = RES * (k + 1); if (t > starts[starts.length - 1]) starts.push(t); }
    while (starts[starts.length - 1] < endTick + RES * B) starts.push(starts[starts.length - 1] + RES * B);
    // fix up measure lengths: merge 1-beat bars into the previous bar, split anything over 7 beats
    const bars = [starts[0]];
    for (let i = 1; i < starts.length; i++) {
      const len = (starts[i] - bars[bars.length - 1]) / RES;
      if (len === 1 && bars.length > 1) bars.pop();
      let a = bars[bars.length - 1];
      while ((starts[i] - a) / RES > Math.max(7, 2 * B - 1)) { a += RES * B; bars.push(a); }
      bars.push(starts[i]);
    }
    const sigs = [];
    for (let i = 0; i + 1 < bars.length; i++) {
      const num = (bars[i + 1] - bars[i]) / RES;
      if (!sigs.length || sigs[sigs.length - 1].num !== num) sigs.push({ tick: bars[i], num });
    }
    const barTicks = bars.filter((t) => t > 0 && t < endTick);
    return {
      tempos: tp.map(({ tick, bpm }) => ({ tick, bpm })), sigs, bars: barTicks, isBar: new Set(bars),
      tOf, tickOf, endTick, firstBeatTime: used[0], M0: barTicks[0] || RES, B, barLen: RES * B,
    };
  }

  /* ---------- Sections from loudness ---------- */
  function buildSections(F, tm) {
    const blocks = [];
    const dbAt = (t0, t1) => {
      const i0 = Math.max(0, Math.floor((t0 - F.t0) * F.fps)), i1 = Math.min(F.nF, Math.ceil((t1 - F.t0) * F.fps));
      if (i1 <= i0) return -100;
      let s = 0; for (let i = i0; i < i1; i++) s += F.rmsDb[i];
      return s / (i1 - i0);
    };
    for (let b = 0; b < tm.bars.length; b += 8) {
      const tk = tm.bars[b], tkEnd = tm.bars[b + 8] !== undefined ? tm.bars[b + 8] : tm.endTick;
      const t0 = tm.tOf(tk), t1 = Math.min(F.dur, tm.tOf(tkEnd));
      if (t1 - t0 < 2) break;
      blocks.push({ tick: tk, db: dbAt(t0, t1) });
    }
    if (!blocks.length) return [{ tick: tm.M0, name: 'Song' }];
    const dbs = blocks.map((b) => b.db);
    const hi = percentile(dbs, 66), lo = percentile(dbs, 33);
    const raw = [];
    blocks.forEach((b, i) => {
      let name;
      if (i === 0) name = 'Intro';
      else if (i === blocks.length - 1 && b.db < hi) name = 'Outro';
      else if (b.db >= hi) name = 'Drop';
      else if (b.db <= lo) name = 'Breakdown';
      else name = i + 1 < blocks.length && blocks[i + 1].db >= hi ? 'Build' : 'Verse';
      if (raw.length && raw[raw.length - 1].name === name) return;
      raw.push({ tick: b.tick, name });
    });
    const tot = {}; raw.forEach((s) => (tot[s.name] = (tot[s.name] || 0) + 1));
    const seen = {};
    return raw.map((s) => { seen[s.name] = (seen[s.name] || 0) + 1; return { tick: s.tick, base: s.name, name: tot[s.name] > 1 ? `${s.name} ${seen[s.name]}` : s.name }; });
  }

  /* ---------- Candidate onsets snapped to a grid ---------- */
  function snapOnsets(peaks, strength, F, tm, g, tol, dbFloor) {
    const slots = new Map();
    for (const i of peaks) {
      const t = F.t0 + i / F.fps;
      if (t < tm.firstBeatTime - 0.03) continue;
      if (F.rmsDb[i] < dbFloor) continue;
      const raw = tm.tickOf(t);
      const q = Math.round(raw / g) * g;
      if (q < RES || q >= tm.endTick) continue;
      if (Math.abs(raw - q) > tol * g) continue;
      const s = strength[i];
      const cur = slots.get(q);
      if (!cur || s > cur.s) slots.set(q, { tick: q, s, i });
    }
    return Array.from(slots.values()).sort((a, b) => a.tick - b.tick);
  }

  /* ---------- Fret (lane) assignment from pitch contour ---------- */
  function assignLanes(notes, K, pitch, F) {
    const ps = notes.map((n) => pitch(n.i));
    const ts = notes.map((n) => F.t0 + n.i / F.fps);
    const lanes = [];
    let prevLane = Math.floor((K - 1) / 2), prevP = null;
    let lo = 0, hi = 0;
    for (let i = 0; i < notes.length; i++) {
      while (lo < i && ts[lo] < ts[i] - 6) lo++;
      while (hi < notes.length && ts[hi] < ts[i] + 6) hi++;
      let below = 0, cnt = 0;
      for (let k = lo; k < hi; k++) { cnt++; if (ps[k] < ps[i]) below++; }
      const rank = cnt > 1 ? below / cnt : 0.5;
      const target = Math.round(rank * (K - 1));
      let lane;
      if (prevP !== null) {
        const d = ps[i] - prevP;
        if (Math.abs(d) < 0.06) lane = prevLane;
        else if (d > 0) lane = target > prevLane ? Math.max(prevLane + (d > 0.5 ? 2 : 1), target) : prevLane + 1;
        else lane = target < prevLane ? Math.min(prevLane - (d < -0.5 ? 2 : 1), target) : prevLane - 1;
        if (Math.abs(lane - target) >= 2) lane = Math.floor((lane + target) / 2);
      } else lane = target;
      lane = Math.max(0, Math.min(K - 1, lane));
      lanes.push(lane);
      prevLane = lane; prevP = ps[i];
    }
    for (let i = 4; i < lanes.length; i++) {
      let same = true;
      for (let k = i - 4; k < i; k++) if (lanes[k] !== lanes[i]) { same = false; break; }
      if (same && notes[i].tick - notes[i - 4].tick <= RES * 4) lanes[i] = lanes[i] < (K - 1) / 2 ? lanes[i] + 1 : lanes[i] - 1;
    }
    return lanes;
  }

  // how long the note that starts at frame i keeps ringing: follow the strongest pitched peak until it fades to half
  function ringSec(F, i, maxSec) {
    const a = F.tonStr, nF = F.nF;
    if (i + 4 >= nF) return 0;
    let ref = 0; for (let k = i + 1; k <= i + 4; k++) ref = Math.max(ref, a[k]);
    if (ref <= 0) return 0;
    let n = 0;
    while (i + 4 + n < nF && n < maxSec * F.fps && a[i + 4 + n] > 0.5 * ref) n++;
    return (n + 3) / F.fps;
  }
  function sustainSec(F, i, maxSec) {
    const i0 = i + 2;
    if (i0 >= F.nF) return 0;
    const ref = F.eMel[i0];
    let n = 0;
    while (i0 + n < F.nF && n < maxSec * F.fps && F.eMel[i0 + n] > 0.55 * ref) n++;
    return n / F.fps;
  }

  /* ---------- Guitar / bass ---------- */
  function genFretted(inst, D, ctx) {
    const { F, tm, density } = ctx;
    const isBass = inst === 'bass';
    const peaks = isBass ? ctx.pk.bass : ctx.pk.guitar;
    const strength = isBass ? F.fBass : F.flux;
    const c = snapOnsets(peaks, strength, F, tm, D.g, D.tol, ctx.dbFloor);
    const S = c.map((x) => x.s);
    const shift = ((50 - density) / 50) * 20 + (isBass ? 8 : 0);
    const pct = (q) => percentile(S, q + shift);
    const kept = [];
    if (D.id === 3) {
      const t = pct(30);
      for (const n of c) if (n.tick % 96 === 0 || n.s >= t) kept.push(n);
    } else if (D.id === 2) {
      const t = pct(25);
      for (const n of c) if (n.tick % RES === 0 || n.s >= t) kept.push(n);
    } else if (D.id === 1) {
      const sMid = pct(45), sHi = pct(88);
      let run = 0;
      for (const n of c) {
        const onbeat = n.tick % RES === 0;
        const follows = kept.length && n.tick - kept[kept.length - 1].tick === 96;
        if (!onbeat && n.s < sMid) continue;
        run = follows ? run + 1 : 1;
        if (!onbeat && run > 2) continue;
        if (onbeat && run > 3 && n.s < sHi) continue;
        kept.push(n);
      }
    } else {
      const t = pct(30), t2 = pct(55);
      for (const n of c) {
        if (n.s < t) continue;
        const last = kept[kept.length - 1];
        if (last && n.tick - last.tick === RES && n.s < t2 && !last.dropGuard) { n.dropGuard = true; continue; }
        kept.push(n);
      }
    }
    const pitch = isBass
      ? (i) => 0.6 * medianAt(F.domBass, i + 1, i + 6) + 0.4 * medianAt(F.centBass, i + 1, i + 6)
      : (i) => 0.6 * medianAt(F.domMel, i + 1, i + 6) + 0.4 * medianAt(F.centMel, i + 1, i + 6);
    const lanes = assignLanes(kept, D.K, pitch, F);
    const SS = kept.map((k) => k.s);
    const p90 = percentile(SS, 90), p96 = percentile(SS, 96), p88 = percentile(SS, 88);
    const out = [];
    let lastChord = -1e9;
    for (let i = 0; i < kept.length; i++) {
      const k = kept[i];
      const next = i + 1 < kept.length ? kept[i + 1].tick : k.tick + RES * 8;
      const gap = next - k.tick;
      let frets = [lanes[i]];
      const L = lanes[i], K = D.K;
      const two = () => { const o = L + 2 <= K - 1 ? L + 2 : L - 2; return [L, o].sort((a, b) => a - b); };
      if (!isBass) {
        if (D.id === 3) {
          if (tm.isBar.has(k.tick) && k.s >= p96 && gap >= RES && k.tick - lastChord >= RES * 2) { const b = Math.min(L, K - 3); frets = [b, b + 1, b + 2]; lastChord = k.tick; }
          else if (k.tick % RES === 0 && k.s >= p90 && gap >= 96 && k.tick - lastChord >= RES * 2) { frets = two(); lastChord = k.tick; }
        } else if (D.id === 2) {
          if (k.tick % RES === 0 && k.s >= p90 && gap >= RES && k.tick - lastChord >= RES * 4) { frets = two(); lastChord = k.tick; }
        } else if (D.id === 1) {
          if (tm.isBar.has(k.tick) && k.s >= p88 && gap >= RES && k.tick - lastChord >= RES * 8) { frets = two(); lastChord = k.tick; }
        }
      }
      let len = 0;
      const tN = F.t0 + k.i / F.fps, susT = tm.tickOf(tN + sustainSec(F, k.i, 4)) - tm.tickOf(tN);
      const minGap = D.id === 0 ? RES : RES * 1.5;
      if (gap >= minGap && susT >= RES * 0.75) {
        len = Math.floor(Math.min(susT, gap - 96) / 96) * 96;
        if (len < 96) len = 0;
      }
      out.push({ tick: k.tick, frets, len });
    }
    return out;
  }

  /* ---------- Drums (4-lane pro: kick, red snare, yellow hat, blue ride, green crash) ---------- */
  function genDrums(D, ctx, sections) {
    const { F, tm, density } = ctx;
    const g = D.g, tol = D.tol;
    const shift = ((50 - density) / 50) * 20;
    const kicks = snapOnsets(ctx.pk.kick, F.fKick, F, tm, g, tol, ctx.dbFloor);
    const snares = snapOnsets(ctx.pk.snare, F.fSnare, F, tm, g, tol, ctx.dbFloor);
    const hats = snapOnsets(ctx.pk.hat, F.fHat, F, tm, D.id === 1 ? RES : D.id === 0 ? RES : g, tol, ctx.dbFloor);
    const pk = (arr) => { const s = arr.map((x) => x.s); return (q) => percentile(s, q + shift); };
    const pK = pk(kicks), pS = pk(snares), pH = pk(hats);
    const slots = new Map();
    const slot = (t) => { let s = slots.get(t); if (!s) { s = { tick: t }; slots.set(t, s); } return s; };

    const kMin = [pK(40), pK(35), pK(15), pK(5)][D.id];
    const sMin = [pS(30), pS(25), pS(15), pS(5)][D.id];
    let lastKick = -1e9;
    for (const k of kicks) {
      if (k.s < kMin) continue;
      if (D.id === 0 && k.tick % RES) continue;
      if ((D.id === 1 || D.id === 2) && k.tick - lastKick === 96 && k.s < pK(D.id === 1 ? 90 : 60)) continue;
      slot(k.tick).kick = k; lastKick = k.tick;
    }
    for (const s of snares) {
      if (s.s < sMin) continue;
      if (D.id === 0 && s.tick % RES) continue;
      slot(s.tick).snare = s;
    }
    if (D.id >= 1) {
      const hMin = [0, pH(20), pH(10), pH(0)][D.id];
      for (const h of hats) {
        if (h.s < hMin) continue;
        if (D.id === 3 && h.tick % 96 && h.s < pH(60)) continue;
        slot(h.tick).hat = h;
      }
    }
    // kick vs snare on the same slot: keep the dominant one unless both are clearly present
    for (const s of slots.values()) {
      if (s.kick && s.snare) {
        const kv = F.fKick[s.kick.i], sv = F.fSnare[s.snare.i];
        if (kv > sv * 1.6) delete s.snare;
        else if (sv > kv * 1.6 || D.id === 0) delete s.kick;
      }
    }
    // crashes: section starts, and big downbeats on Hard/Expert
    const secTicks = new Set(sections.map((s) => s.tick));
    const kickHi = pK(95);
    let lastCrash = -1e9;
    const measStart = (t) => tm.isBar.has(t);
    for (const s of Array.from(slots.values())) {
      if (secTicks.has(s.tick) && (s.kick || s.snare || s.hat)) { s.crash = true; lastCrash = s.tick; }
    }
    for (const t of secTicks) {
      if (!slots.has(t)) {
        // put a crash + kick on a section start if there is energy there
        const i = Math.round((tm.tOf(t) - F.t0) * F.fps);
        if (i >= 0 && i < F.nF && F.rmsDb[i] > ctx.dbFloor + 12) { const s = slot(t); s.crash = true; s.kickFake = true; }
      }
    }
    if (D.id >= 2) {
      for (const s of Array.from(slots.values()).sort((a, b) => a.tick - b.tick)) {
        if (s.kick && measStart(s.tick) && s.kick.s >= kickHi && s.tick - lastCrash >= RES * 16) { s.crash = true; lastCrash = s.tick; }
      }
    }
    const secAt = (t) => { let cur = sections[0]; for (const s of sections) if (s.tick <= t) cur = s; return cur; };
    const out = [];
    for (const s of Array.from(slots.values()).sort((a, b) => a.tick - b.tick)) {
      const pads = [], cym = [];
      if (s.kick || s.kickFake) pads.push(0);
      if (s.snare) pads.push(1);
      if (s.crash) { pads.push(4); cym.push(68); }
      if (s.hat && !(s.snare && s.crash) && !s.crash) {
        const ride = D.id >= 2 && secAt(s.tick).base === 'Drop';
        if (ride) { pads.push(3); cym.push(67); } else { pads.push(2); cym.push(66); }
      }
      if (!pads.length) continue;
      out.push({ tick: s.tick, frets: pads.sort((a, b) => a - b), cym, len: 0 });
    }
    return out;
  }

  /* ---------- Drums v2: Expert from the audio and a learned groove prior, lower difficulties by reduction ----------
     Each 16th-note slot gets a kick/snare/hat candidate from the drum onsets. A hit is kept when its strength
     (rank within the song) beats a threshold that depends on how often human charters put that drum on that
     16th of the bar (snare on 2 and 4, kick on 1 and 3, hats on 8ths...). Hard/Medium/Easy then keep the
     share of Expert gems that human charts keep for each kind of gem and beat position. */
  function rankFn(vals) {
    const a = Float64Array.from(vals).sort();
    return (v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; } return a.length > 1 ? lo / (a.length - 1) : 0.5; };
  }
  function barOf(tm, tick) {
    const b = tm.bars; let lo = 0, hi = b.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (b[m] <= tick) lo = m; else hi = m - 1; }
    const start = b[lo], end = lo + 1 < b.length ? b[lo + 1] : start + tm.barLen;
    return { idx: lo, start, len: end - start };
  }
  const GENERIC_PRIOR = (slot) => (slot % 4 === 0 ? 0.35 : slot % 2 === 0 ? 0.2 : 0.05);
  function genDrumsExpert(ctx, sections, plan) {
    const { tm, density, opts } = ctx;
    const Fd = (ctx.stems && ctx.stems.drums) || ctx.F;
    const stem = Fd !== ctx.F;
    const dbFloor = stem ? stemFloor(Fd) : ctx.dbFloor;
    const delta = 0.04 * Math.pow(2, (50 - density) / 50);
    const pk = stem ? {
      kick: pickPeaks(Fd.fKick, Fd.fps, delta * 1.5, 0.08), snare: pickPeaks(Fd.fSnare, Fd.fps, delta * 1.5, 0.08), hat: pickPeaks(Fd.fHat, Fd.fps, delta * 1.2, 0.06),
    } : ctx.pk;
    const cands = {
      kick: snapOnsets(pk.kick, Fd.fKick, Fd, tm, 48, 0.5, dbFloor),
      snare: snapOnsets(pk.snare, Fd.fSnare, Fd, tm, 48, 0.5, dbFloor),
      hat: snapOnsets(pk.hat, Fd.fHat, Fd, tm, 48, 0.5, dbFloor),
    };
    const dens = (density - 50) / 50 + (opts.drumBusy || 0); // -1..1 (+ genre style)
    const A = 0.9, B = { kick: 0.18, snare: 0.16, hat: 0.18 };
    const slots = new Map();
    const slot = (t) => { let x = slots.get(t); if (!x) { x = { tick: t, g: {} }; slots.set(t, x); } return x; };
    const rawSnare = new Map();
    for (const cls of ['kick', 'snare', 'hat']) {
      const list = cands[cls]; if (!list.length) continue;
      const rk = rankFn(list.map((c) => c.s));
      if (cls === 'snare') for (const c of list) rawSnare.set(c.tick, rk(c.s));
      for (const c of list) {
        const bar = barOf(tm, c.tick), off = c.tick - bar.start, sl = off / 48;
        const prior = bar.len === 768 && tm.B === 4 && Number.isInteger(sl) ? MODEL.groove[cls][sl] : GENERIC_PRIOR(Math.round(sl));
        const r = rk(c.s);
        const need = 1 - Math.min(0.95, A * prior + B[cls] + 0.15 * dens);
        if (r >= need) slot(c.tick).g[cls] = r;
      }
    }
    // kick and snare on the same 16th usually means one bleeding into the other: keep both only if both are strong
    for (const x of slots.values()) {
      if (x.g.kick !== undefined && x.g.snare !== undefined) {
        const i = Math.round((tm.tOf(x.tick) - Fd.t0) * Fd.fps);
        const kv = Fd.fKick[i] || 0, sv = Fd.fSnare[i] || 0;
        if (kv > sv * 1.8 && x.g.snare < 0.7) delete x.g.snare; else if (sv > kv * 1.8 && x.g.kick < 0.7) delete x.g.kick;
      }
    }
    // toms outside fills (drum part only): snare-band hits with the least snare crack for their body
    // energy. Only used with a separate drum part, where this is measurable (on a full mix it is not).
    const TQ = G.__tomQ ?? 0;
    if (stem && TQ > 0) {
      const xs = [...slots.values()].filter((x) => x.g.snare !== undefined && x.g.kick === undefined);
      const tn = (t) => { const i = Math.round((tm.tOf(t) - Fd.t0) * Fd.fps); let a = 0, b = 0; for (let k = i - 1; k <= i + 2; k++) { a = Math.max(a, Fd.fTom[k] || 0); b = Math.max(b, Fd.fSnare[k] || 0); } return a / (b + 0.05); };
      const vals = xs.map((x) => tn(x.tick)), cut = percentile(vals, 100 * (1 - TQ));
      xs.forEach((x, k) => { if (vals[k] >= cut) { x.g.tom = 3; x.g.tomS = x.g.snare; delete x.g.snare; delete x.g.hat; } });
    }
    // timekeeping: charters keep a steady hat/ride line through a groove even where the mix hides it.
    // A bar with a groove (2+ kick/snare hits) gets hats on every 8th when it already shows 3+ hat hits
    // on 8ths, otherwise on every beat.
    if (opts.fillHats !== false) {
      const byBar = new Map();
      for (const x of slots.values()) { const b = barOf(tm, x.tick); if (!byBar.has(b.idx)) byBar.set(b.idx, { b, xs: [] }); byBar.get(b.idx).xs.push(x); }
      for (const { b, xs } of byBar.values()) {
        if (b.len !== tm.barLen) continue;
        const ks = xs.filter((x) => x.g.kick !== undefined || x.g.snare !== undefined).length;
        if (ks < 2) continue;
        const h8 = xs.filter((x) => x.g.hat !== undefined && (x.tick - b.start) % 96 === 0).length;
        const step = h8 >= 3 ? 96 : RES;
        for (let t = b.start; t < b.start + b.len; t += step) { const x = slot(t); if (x.g.hat === undefined) x.g.hat = 0.3; }
      }
    }
    const secStart = new Set(sections.map((s) => s.tick));
    const chorusAt =(t) => { let cur = sections[0]; for (const s of sections) if (s.tick <= t) cur = s; return cur && /^Chorus/.test(cur.name); };
    // crashes: every section start with some energy, plus loud downbeats (at most one per 4 bars)
    const fl = Fd.flux, rkF = rankFn(Array.from(fl).filter((v, i) => i % 4 === 0));
    let lastCrash = -1e9;
    const sorted = () => Array.from(slots.values()).sort((a, b) => a.tick - b.tick);
    for (const t of secStart) {
      const i = Math.round((tm.tOf(t) - Fd.t0) * Fd.fps);
      if (i >= 0 && i < Fd.nF && Fd.rmsDb[i] > dbFloor + 10) { const x = slot(t); x.g.crash = 1; if (x.g.kick === undefined) x.g.kick = 0.6; }
    }
    for (const x of sorted()) {
      if (x.g.crash) { lastCrash = x.tick; continue; }
      if (!tm.isBar.has(x.tick) || x.g.kick === undefined) continue;
      const i = Math.round((tm.tOf(x.tick) - Fd.t0) * Fd.fps);
      let m = 0; for (let k = i - 2; k <= i + 2; k++) m = Math.max(m, fl[k] || 0);
      if (rkF(m) >= 0.96 && x.tick - lastCrash >= tm.barLen * 4) { x.g.crash = rkF(m); lastCrash = x.tick; }
    }
    // tom fills: the last beat before a section change (or every 8th bar) with several snare-band hits
    const FE = G.__fillEvery || 8, TT = G.__tomT ?? 1;
    const fillEnds = new Set(secStart);
    for (let b = FE; b < tm.bars.length; b += FE) fillEnds.add(tm.bars[b]);
    // how "drum-body" each onset is: toms ring lower and have less snare-wire crack than a snare
    const tomness = (t) => { const i = Math.round((tm.tOf(t) - Fd.t0) * Fd.fps); let a = 0, b = 0; for (let k = i - 1; k <= i + 2; k++) { a = Math.max(a, Fd.fTom[k] || 0); b = Math.max(b, Fd.fSnare[k] || 0); } return a / (b + 0.05); };
    for (const e of fillEnds) {
      // snare-band onsets in the last beat (or last two beats) before the boundary, even weak ones
      const near = (a) => [...rawSnare].filter(([t, r]) => t >= e - a && t < e && r >= 0.35).sort((x, y) => x[0] - y[0]);
      let hits = near(RES);
      if (hits.length < 3) { hits = near(2 * RES); if (hits.length < 5) continue; }
      for (const x of slots.values()) if (x.tick >= hits[0][0] && x.tick < e) { delete x.g.hat; delete x.g.snare; }
      hits.forEach(([t, r], k) => { const x = slot(t); if (r > TT) { x.g.snare = r; return; } x.g.tom = 2 + Math.min(2, Math.floor((k * 3) / hits.length)); x.g.tomS = r; });
    }
    const out = [];
    for (const x of sorted()) {
      const pads = [], cym = [], str = {};
      if (x.g.kick !== undefined) { pads.push(0); str[0] = x.g.kick; }
      if (x.g.snare !== undefined) { pads.push(1); str[1] = x.g.snare; }
      if (x.g.tom !== undefined) { pads.push(x.g.tom); str[x.g.tom] = x.g.tomS; }
      if (x.g.crash) { if (!pads.includes(4)) { pads.push(4); cym.push(68); str[4] = 1; } }
      else if (x.g.hat !== undefined && x.g.tom === undefined) {
        const lane = chorusAt(x.tick) ? 3 : 2;
        if (!pads.includes(lane)) { pads.push(lane); cym.push(64 + lane); str[lane] = x.g.hat; }
      }
      if (!pads.length) continue;
      out.push({ tick: x.tick, frets: pads.sort((a, b) => a - b), cym, len: 0, str });
    }
    return out;
  }
  function reduceDrums(expert, d, tm) {
    if (d === 3) return expert;
    const K = MODEL.keep[d];
    const groups = new Map();
    for (const n of expert) {
      const bar = barOf(tm, n.tick), off = n.tick - bar.start;
      const pos = off % RES === 0 ? 0 : off % 96 === 0 ? 1 : 2;
      for (const p of n.frets) {
        const cls = p === 0 ? 'kick' : p === 1 ? 'snare' : n.cym.includes(64 + p) ? 'cym' : 'tom';
        const key = cls + pos;
        if (!groups.has(key)) groups.set(key, { p: K[cls][pos], items: [] });
        groups.get(key).items.push({ n, p, s: (n.str && n.str[p]) ?? 0.5 });
      }
    }
    const keep = new Set();
    for (const g of groups.values()) {
      g.items.sort((a, b) => b.s - a.s);
      const k = Math.round(g.p * g.items.length);
      for (let i = 0; i < k; i++) keep.add(g.items[i]);
    }
    const byNote = new Map();
    for (const g of groups.values()) for (const it of g.items) if (keep.has(it)) { if (!byNote.has(it.n)) byNote.set(it.n, []); byNote.get(it.n).push(it.p); }
    const out = [];
    let lastTick = -1e9;
    for (const n of expert) {
      let pads = byNote.get(n);
      if (!pads && d === 0) {
        // Easy keeps a steady quarter-note pulse: a beat that lost every gem keeps one - the kick on
        // beat 1, otherwise its cymbal or snare
        const off = n.tick - barOf(tm, n.tick).start;
        if (off % RES === 0) {
          const strong = off === 0;
          const cy = n.frets.find((p) => n.cym.includes(64 + p));
          const pick = strong && n.frets.includes(0) ? 0 : cy !== undefined ? cy : n.frets.includes(1) ? 1 : n.frets.includes(0) ? 0 : n.frets[0];
          pads = [pick];
        }
      }
      if (!pads) continue;
      pads = pads.slice().sort((a, b) => a - b);
      const maxPads = d === 0 ? 2 : 3;
      while (pads.length > maxPads) pads.splice(pads.indexOf(0) >= 0 ? pads.indexOf(0) : pads.length - 1, 1);
      if (d === 0 && pads.includes(0) && pads.length > 1) {
        // Easy (as in human charts): the kick is played on its own; with a snare it drops, and with a
        // cymbal on beat 1 the kick wins (unless that cymbal is a crash), elsewhere the cymbal wins
        const off = n.tick - barOf(tm, n.tick).start, strong = off === 0;
        if (pads.includes(1) || !strong || pads.includes(4)) pads = pads.filter((p) => p !== 0);
        else pads = [0];
      }
      const minGap = d === 0 ? RES / 2 : d === 1 ? 48 : 0;
      if (n.tick - lastTick < minGap) continue;
      lastTick = n.tick;
      out.push({ tick: n.tick, frets: pads, cym: n.cym.filter((c) => pads.includes(c - 64)), len: 0 });
    }
    return out;
  }

  /* ---------- Drum fills (star power activation) ----------
     Rock Band style: the drummer activates star power by playing a short freestyle fill that ends on a
     crash. Fills go before section changes (at least 4 bars apart, never inside a star power phrase),
     two beats long and ending on the first note of the new section. */
  function drumFills(byDiff, sections, tm, sp) {
    const out = {};
    for (const d of [0, 1, 2, 3]) {
      const notes = byDiff[d], ticks = new Set(notes.map((n) => n.tick)), list = [];
      let last = -1e9;
      for (const s of sections.slice(1)) {
        if (!ticks.has(s.tick) || s.tick - last < tm.barLen * 4) continue;
        const a = s.tick - 2 * RES;
        if ((sp[d] || []).some((p) => p.tick < s.tick + 1 && p.tick + p.len > a)) continue;
        list.push({ tick: a, len: 2 * RES + 1 }); last = s.tick;
      }
      out[d] = list;
    }
    return out;
  }

  /* ---------- Star power v2: about 2.7 phrases a minute, usually one bar long (as in human charts) ---------- */
  function spWindows2(notes, tm) {
    const nb = tm.bars.length; if (nb < 4) return [];
    const bars = tm.bars.concat([tm.endTick]);
    const cnt = new Array(nb).fill(0);
    let bi = 0;
    for (const n of notes) { while (bi + 1 < nb && bars[bi + 1] <= n.tick) bi++; cnt[bi]++; }
    const barSec = (tm.tOf(bars[nb]) - tm.tOf(bars[0])) / nb;
    const every = Math.max(6, Math.round(60 / MODEL.sp.perMin / Math.max(0.5, barSec)));
    const wins = [];
    for (let b = 1; b < nb; b += every) {
      let best = -1, bs = 0;
      for (let m = b; m < Math.min(nb, b + every); m++) {
        const sc = cnt[m] >= 3 ? cnt[m] + (m + 1 < nb && cnt[m + 1] === 0 ? 2 : 0) : 0; // favour a bar that ends a phrase
        if (sc > bs) { bs = sc; best = m; }
      }
      if (best < 0) continue;
      const two = cnt[best] < 5 && best + 1 < nb && cnt[best + 1] > 0;
      wins.push([bars[best], bars[best + (two ? 2 : 1)]]);
    }
    return wins;
  }

  /* ---------- Section boundaries from change points ----------
     A boundary is likely where the 4 bars before and the 4 bars after sound different (harmony, rhythm,
     loudness). Peaks of that change, at least 4 bars apart, cut the song; long stretches are split every 8 bars. */
  function segmentBars(F, tm) {
    const bars = barFeatures(F, tm), nb = bars.length;
    if (nb < 12) { const out = []; for (let b = 0; b < nb; b += 8) out.push(b); return out; }
    const dim = bars[0].vec.length;
    const mean = (a, b) => { const v = new Float32Array(dim); for (let i = Math.max(0, a); i < Math.min(nb, b); i++) for (let k = 0; k < dim; k++) v[k] += bars[i].vec[k]; return normVec(v); };
    const db = bars.map((b) => { const i0 = Math.max(0, Math.floor((tm.tOf(b.start) - F.t0) * F.fps)), i1 = Math.min(F.nF, Math.ceil((tm.tOf(b.end) - F.t0) * F.fps)); let s = 0; for (let i = i0; i < i1; i++) s += F.rmsDb[i]; return s / Math.max(1, i1 - i0); });
    const nov = new Float32Array(nb);
    for (let b = 2; b < nb - 1; b++) {
      const w = 4, d = 1 - cosSim(mean(b - w, b), mean(b, b + w));
      const ldb = (db.slice(b, b + w).reduce((x, y) => x + y, 0) / Math.min(w, nb - b)) - (db.slice(Math.max(0, b - w), b).reduce((x, y) => x + y, 0) / Math.min(w, b));
      nov[b] = d + 0.02 * Math.abs(ldb);
    }
    const order = Array.from(nov.keys()).filter((b) => b >= 2 && b < nb - 2).sort((a, b) => nov[b] - nov[a]);
    const thr = percentile(Array.from(nov).slice(2, nb - 1), 75);
    const cuts = [0];
    for (const b of order) {
      if (nov[b] < thr) break;
      if (cuts.every((c) => Math.abs(c - b) >= 4)) cuts.push(b);
    }
    cuts.sort((a, b) => a - b);
    const out = [];
    cuts.forEach((c, i) => { const e = i + 1 < cuts.length ? cuts[i + 1] : nb; for (let b = c; b < e; b += 8) { if (e - b < 4 && out.length) break; out.push(b); } });
    return out;
  }

  /* ---------- Section names from repetition ----------
     The song is cut into 8-bar blocks; each block is described by which phrase groups it contains.
     Blocks that share most of their phrase groups are the same kind of section. The repeated kind that
     is loudest becomes the Chorus, the repeated kind that comes first the Verse; one-off blocks are the
     Intro/Outro at the ends and a Bridge or Solo in between. */
  function nameSections(F, tm, plan, starts) {
    const nb = tm.bars.length;
    const blocks = [];
    starts = starts || Array.from({ length: Math.ceil(nb / 8) }, (_, i) => i * 8);
    for (let si = 0; si < starts.length; si++) {
      const b = starts[si], b2 = si + 1 < starts.length ? starts[si + 1] : nb;
      const start = tm.bars[b], end = b2 < nb ? tm.bars[b2] : tm.endTick;
      if (tm.tOf(end) - tm.tOf(start) < 2) break;
      const ids = new Set(plan.phrases.filter((p) => p.start >= start && p.start < end).map((p) => p.cluster.id));
      const i0 = Math.max(0, Math.floor((tm.tOf(start) - F.t0) * F.fps)), i1 = Math.min(F.nF, Math.ceil((tm.tOf(end) - F.t0) * F.fps));
      let db = 0, ton = 0; for (let i = i0; i < i1; i++) { db += F.rmsDb[i]; ton += F.tonStr[i]; }
      const nf = Math.max(1, i1 - i0);
      const ch = new Float32Array(12); for (let i = i0; i < i1; i++) for (let c = 0; c < 12; c++) ch[c] += F.chroma[i * 12 + c];
      blocks.push({ tick: start, ids, db: db / nf, ton: ton / nf, ch: normVec(ch), nBars: b2 - b });
    }
    if (!blocks.length) return [{ tick: tm.M0, name: 'Song', base: 'Song' }];
    const kinds = [];
    const jac = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / Math.max(1, a.size + b.size - i); };
    const SECW = G.__secw || [0.5, 0.5, 0.7];
    for (const bl of blocks) {
      let best = null, bs = 0;
      for (const k of kinds) { const j = SECW[0] * jac(bl.ids, k.ids) + SECW[1] * cosSim(bl.ch, k.ch); if (j > bs) { bs = j; best = k; } }
      if (best && bs >= SECW[2]) { best.blocks.push(bl); for (const x of bl.ids) best.ids.add(x); bl.kind = best; }
      else { const k = { ids: new Set(bl.ids), blocks: [bl], ch: bl.ch }; kinds.push(k); bl.kind = k; }
    }
    // a kind counts as repeated when it comes back after something else
    for (const k of kinds) {
      const idx = k.blocks.map((b) => blocks.indexOf(b));
      k.returns = idx.some((v, i) => i > 0 && v - idx[i - 1] > 1);
      k.db = k.blocks.reduce((a, b) => a + b.db, 0) / k.blocks.length;
      k.first = idx[0];
    }
    const dbs = blocks.map((b) => b.db), hi = percentile(dbs, 60), ton = percentile(blocks.map((b) => b.ton), 80);
    const rep = kinds.filter((k) => k.returns);
    let chorus = null, verse = null;
    if (rep.length) {
      const bars = (k) => k.blocks.reduce((a, b) => a + b.nBars, 0);
      const CH = G.__chorusRule || 'db';
      chorus = rep.reduce((a, k) => (CH === 'db' ? (k.db > a.db ? k : a) : CH === 'count' ? (k.blocks.length > a.blocks.length || (k.blocks.length === a.blocks.length && k.db > a.db) ? k : a) : (k.db + 1.5 * k.blocks.length > a.db + 1.5 * a.blocks.length ? k : a)));
      const others = rep.filter((k) => k !== chorus);
      if (others.length) verse = others.reduce((a, k) => (k.first < a.first ? k : a));
      if (verse && verse.first > chorus.first && verse.db > chorus.db - 1) { const t = chorus; chorus = verse; verse = t; }
    }
    const raw = blocks.map((b, i) => {
      const k = b.kind;
      if (k === chorus) return 'Chorus';
      if (k === verse) return 'Verse';
      if (i === 0) return 'Intro';
      if (i === blocks.length - 1) return 'Outro';
      if (rep.includes(k)) {
        const nxt = blocks[i + 1];
        return nxt && nxt.kind === chorus ? 'Pre-Chorus' : 'Verse';
      }
      if (!rep.length) return b.db >= hi ? 'Chorus' : 'Verse';
      return b.db >= hi && b.ton >= ton ? 'Solo' : 'Bridge';
    });
    // the run before the first verse/chorus is the intro; the run after the last is the outro
    const firstMain = raw.findIndex((n) => n === 'Verse' || n === 'Chorus');
    for (let i = 0; i < firstMain; i++) raw[i] = 'Intro';
    let lastMain = -1; raw.forEach((n, i) => { if (n === 'Verse' || n === 'Chorus') lastMain = i; });
    if (lastMain >= 0) for (let i = lastMain + 1; i < raw.length; i++) raw[i] = 'Outro';
    const merged = [];
    raw.forEach((name, i) => { if (!merged.length || merged[merged.length - 1].base !== name) merged.push({ tick: blocks[i].tick, base: name }); });
    const tot = {}; merged.forEach((x) => (tot[x.base] = (tot[x.base] || 0) + 1));
    const seen = {};
    return merged.map((x) => { seen[x.base] = (seen[x.base] || 0) + 1; return { tick: x.tick, base: x.base, name: tot[x.base] > 1 && !['Intro', 'Outro'].includes(x.base) ? `${x.base} ${seen[x.base]}` : x.base }; });
  }

  /* ---------- Star power phrases (same measures across difficulties) ---------- */
  function spWindows(notes, tm) {
    const wins = [];
    const ticks = notes.map((n) => n.tick);
    const bars = tm.bars.concat([tm.endTick + RES * 4, tm.endTick + RES * 8]);
    const nMeas = tm.bars.length;
    for (let blk = 0; blk < nMeas; blk += 16) {
      let best = null;
      for (let m = blk; m < Math.min(blk + 16, nMeas) - 1; m++) {
        const a = bars[m], b = bars[m + 2];
        let cnt = 0; for (const t of ticks) if (t >= a && t < b) cnt++;
        if (cnt >= 4 && (!best || cnt > best[0])) best = [cnt, a, b];
      }
      if (best) wins.push([best[1], best[2]]);
    }
    return wins;
  }
  function spPhrases(notes, wins) {
    const out = [];
    for (const [a, b] of wins) {
      const inside = notes.filter((n) => n.tick >= a && n.tick < b);
      if (inside.length >= 2) out.push({ tick: inside[0].tick, len: inside[inside.length - 1].tick - inside[0].tick + 1 });
    }
    return out;
  }

  /* ---------- Repetition-aware pattern generation (guitar and bass) ----------
     1. Split the song into phrases (1, 2 or 4 bars, whichever the music repeats at).
     2. Group phrases that sound alike (rhythm + harmony fingerprint per 16th note).
     3. For each group, vote on the rhythm across every repeat, then build one fret pattern from
        tidy runs and repeats (pitch only steers the direction), and stamp it onto every repeat. */
  function rng32(a) { return function () { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function localMax(a, i) { return Math.max(a[i - 1] || 0, a[i], a[i + 1] || 0); }
  function salienceEnv(F, inst) {
    const n = F.nF, out = new Float32Array(n);
    let mx = 1e-9;
    for (let i = 0; i < n; i++) {
      let v;
      if (inst === 'bass') v = F.fBass[i];
      else {
        const fl = F.flux[i] + 1e-3, low = Math.max(localMax(F.fBass, i), localMax(F.fKick, i));
        const hatShare = Math.min(1, localMax(F.fHat, i) / fl);
        // favour the low/mid groove (bass, kick) and play down hi-hat-only hits, as guitar charters do
        v = F.flux[i] * (0.6 + 0.8 * Math.min(1, low / fl)) * (1 - 0.6 * hatShare);
      }
      out[i] = v; if (v > mx) mx = v;
    }
    for (let i = 0; i < n; i++) out[i] /= mx;
    return out;
  }
  const cosSim = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  function normVec(v) { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; s = Math.sqrt(s) || 1; for (let i = 0; i < v.length; i++) v[i] /= s; return v; }
  function barFeatures(F, tm) {
    const starts = tm.bars.concat([tm.endTick]);
    const out = [];
    for (let b = 0; b + 1 < starts.length; b++) {
      const start = starts[b], end = starts[b + 1], len = end - start;
      const vec = new Float32Array(16 * 14);
      for (let s = 0; s < 16; s++) {
        const i0 = Math.max(0, Math.floor((tm.tOf(start + (len * s) / 16) - F.t0) * F.fps));
        const i1 = Math.min(F.nF, Math.max(i0 + 1, Math.floor((tm.tOf(start + (len * (s + 1)) / 16) - F.t0) * F.fps)));
        const ch = new Float32Array(12); let on = 0, bs = 0;
        for (let i = i0; i < i1; i++) { for (let c = 0; c < 12; c++) ch[c] += F.chroma[i * 12 + c]; on = Math.max(on, F.flux[i]); bs = Math.max(bs, F.fBass[i]); }
        normVec(ch);
        for (let c = 0; c < 12; c++) vec[s * 14 + c] = ch[c];
        vec[s * 14 + 12] = 1.5 * on; vec[s * 14 + 13] = bs;
      }
      out.push({ start, end, vec: normVec(vec) });
    }
    return out;
  }
  function phrasePlan(F, tm, sections, repetition) {
    const bars = barFeatures(F, tm);
    const lagSim = (k) => { let s = 0, c = 0; for (let i = 0; i + k < bars.length; i++) { s += cosSim(bars[i].vec, bars[i + k].vec); c++; } return c ? s / c : 0; };
    const s1 = lagSim(1), s2 = lagSim(2), s4 = lagSim(4);
    let L = 1;
    if (s2 > s1 + 0.02) L = 2;
    if (s4 > Math.max(s1, s2) + 0.02) L = 4;
    // phrases never cross a section boundary
    const barIdx = new Map(bars.map((b, i) => [b.start, i]));
    const secStarts = sections.map((s) => barIdx.get(s.tick)).filter((i) => i !== undefined).sort((a, b) => a - b);
    if (!secStarts.length || secStarts[0] !== 0) secStarts.unshift(0);
    const phrases = [];
    secStarts.forEach((a, si) => {
      const b = si + 1 < secStarts.length ? secStarts[si + 1] : bars.length;
      for (let j = a; j < b; j += L) {
        const k = Math.min(j + L, b), parts = bars.slice(j, k);
        const vec = new Float32Array(parts.length * 16 * 14);
        parts.forEach((p, q) => vec.set(p.vec, q * 16 * 14));
        // loudness and busyness of the phrase: repeats must match these too, so a quiet breakdown
        // never inherits the full chorus pattern just because it plays the same chords
        const i0 = Math.max(0, Math.floor((tm.tOf(bars[j].start) - F.t0) * F.fps)), i1 = Math.min(F.nF, Math.ceil((tm.tOf(bars[k - 1].end) - F.t0) * F.fps));
        let db = 0, act = 0; for (let i = i0; i < i1; i++) { db += F.rmsDb[i]; act += F.flux[i]; }
        const nfr = Math.max(1, i1 - i0);
        phrases.push({ start: bars[j].start, end: bars[k - 1].end, nBars: k - j, vec: normVec(vec), db: db / nfr, act: act / nfr });
      }
    });
    const tau = repetition <= 0 ? Infinity : 0.97 - 0.27 * (repetition / 100);
    const clusters = [];
    for (const p of phrases) {
      let best = null, bs = -1;
      for (const c of clusters) {
        if (c.nBars !== p.nBars) continue;
        const cdb = c.members.reduce((a, q) => a + q.db, 0) / c.members.length, cact = c.members.reduce((a, q) => a + q.act, 0) / c.members.length;
        if (Math.abs(p.db - cdb) > 9) continue; // only rule out wildly different loudness here; repeats are checked note by note later
        const s = cosSim(p.vec, c.centroid); if (s > bs) { bs = s; best = c; }
      }
      if (best && bs >= tau) {
        best.members.push(p); p.cluster = best;
        for (let i = 0; i < best.sum.length; i++) best.sum[i] += p.vec[i];
        best.centroid = normVec(Float32Array.from(best.sum));
      } else {
        const c = { id: clusters.length, nBars: p.nBars, members: [p], sum: Float32Array.from(p.vec), centroid: Float32Array.from(p.vec) };
        clusters.push(c); p.cluster = c;
      }
    }
    return { L, phrases, clusters, lagSims: [s1, s2, s4] };
  }

  // Fret pattern for one phrase. Notes are split into short groups (at a beat-long gap, a bar line, or when a
  // run has used the whole hand position). Each group gets one shape, steered by its overall pitch trend:
  // rising -> a run up, falling -> a run down, flat -> the same fret repeated. Same input -> same pattern.
  function patternFrets(notes, K, move, rng, variation, barLen = 768) {
    const out = new Array(notes.length);
    if (!notes.length) return out;
    const span = move < 25 ? Math.min(K, 3) : move < 50 ? Math.min(K, 4) : K;
    const maxStep = move < 25 ? 1 : 2, bigJump = move >= 75 ? 3 : 5; // semitones of pitch move that earn a 2-fret step
    // hand position: calm settings stay centred; each shuffle variation moves and/or mirrors every part
    const v = variation || 0, slots = K - span + 1;
    const lo0 = move < 25 ? Math.floor((K - span) / 2) : Math.floor(rng() * slots);
    const lo = move < 25 ? lo0 : (lo0 + (v >> 2)) % slots, hi = lo + span - 1;
    const mirror = (rng() < 0.5) !== (v % 2 === 1);
    const flipStarts = ((v >> 1) & 1) === 1; // variation: runs start from the other end of their range
    const ps = notes.map((n) => n.pitch).filter((p) => isFinite(p) && p > 0).sort((a, b) => a - b);
    const rankRaw = (p) => { if (!ps.length || !isFinite(p) || p <= 0) return 0.5; let b = 0; while (b < ps.length && ps[b] < p) b++; return b / Math.max(1, ps.length - 1); };
    const rankOf = (p) => (flipStarts ? 1 - rankRaw(p) : rankRaw(p));
    const segs = []; let cur = [];
    notes.forEach((n, i) => {
      const gap = cur.length ? n.rel - notes[i - 1].rel : 0;
      if (cur.length && (gap >= RES || n.rel % barLen === 0 || cur.length >= span)) { segs.push(cur); cur = []; }
      cur.push(i);
    });
    if (cur.length) segs.push(cur);
    let prevEnd = null;
    for (const g of segs) {
      const pv = g.map((i) => notes[i].pitch).map((p) => (isFinite(p) && p > 0 ? p : NaN));
      const valid = pv.map((p, k) => [k, p]).filter(([, p]) => isFinite(p));
      let slope = 0;
      if (valid.length >= 2) {
        const mx = valid.reduce((a, [k]) => a + k, 0) / valid.length, my = valid.reduce((a, [, p]) => a + p, 0) / valid.length;
        let num = 0, den = 0; for (const [k, p] of valid) { num += (k - mx) * (p - my); den += (k - mx) * (k - mx); }
        slope = den ? num / den : 0;
      }
      const total = slope * (g.length - 1);
      const dir = g.length < 2 || Math.abs(total) < 1 ? 0 : Math.sign(total);
      const step = dir * (maxStep > 1 && g.length <= 3 ? 2 : 1);
      const room = Math.max(0, span - 1 - Math.abs(step) * (g.length - 1));
      let f;
      if (dir > 0) f = lo + Math.round(room * rankOf(pv[0]));
      else if (dir < 0) f = hi - Math.round(room * (1 - rankOf(pv[0])));
      else f = lo + Math.round((span - 1) * rankOf(pv[0]));
      // a single note or a flat group right after a run continues from where the hand is, when the pitch allows
      if (!dir && prevEnd !== null && g.length === 1 && Math.abs(f - prevEnd) > 2) f = prevEnd + Math.sign(f - prevEnd);
      if (!dir && g.length >= 3 && span > 1) {
        // no clear pitch movement over 3+ notes: move between two neighbouring frets in pairs (f f g g) instead of hammering one
        const w = move >= 75 && hi - lo >= 2 ? 2 : 1;
        const other = f + w <= hi ? f + w : f - w;
        g.forEach((i, k) => { out[i] = (k >> 1) % 2 ? other : f; });
      } else if (dir) {
        // a run in one direction; each step is 0, 1 or 2 frets depending on how far the pitch moved
        out[g[0]] = Math.max(lo, Math.min(hi, f));
        let cur = out[g[0]], d = dir;
        for (let k = 1; k < g.length; k++) {
          const dp = isFinite(pv[k]) && isFinite(pv[k - 1]) ? pv[k] - pv[k - 1] : dir;
          let mag = Math.sign(dp) !== Math.sign(d) || Math.abs(dp) < 1 ? 0 : Math.abs(dp) >= bigJump && maxStep > 1 ? 2 : 1;
          if (k === 1 && !mag) mag = 1; // a run always starts moving
          let nx = cur + d * mag;
          if (nx < lo || nx > hi) { d = -d; nx = cur + d * mag; } // bounce off the edge of the hand position
          cur = Math.max(lo, Math.min(hi, nx));
          out[g[k]] = cur;
        }
      } else for (const i of g) out[i] = Math.max(lo, Math.min(hi, f));
      prevEnd = out[g[g.length - 1]];
    }
    return out.map((f) => (mirror ? lo + hi - f : f));
  }

  /* Learned from 172 human charts (Guitar Hero, Rock Band, customs; see bench/learn.py):
     notes per second, share of chords, chord shapes (fret offsets from the lowest fret, with weights),
     how often taps and open notes appear, a 16th-note groove prior for drums, how much of the Expert
     drum part each lower difficulty keeps, and star power frequency/length. */
  const MODEL = {
    nps: { guitar: [1.24, 1.89, 2.79, 3.54], bass: [1.16, 1.84, 2.69, 3.11] },
    chordRate: { guitar: [0.0, 0.27, 0.37, 0.34], bass: [0, 0, 0, 0.01] },
    shapes: {
      guitar: [
        [[[0, 1], 0.6], [[0, 2], 0.4]],
        [[[0, 1], 0.7], [[0, 2], 0.3]],
        [[[0, 1], 0.49], [[0, 2], 0.43], [[0, 3], 0.08]],
        [[[0, 1], 0.41], [[0, 2], 0.38], [[0, 3], 0.08], [[0, 1, 2], 0.06], [[0, 2, 3], 0.04], [[0, 1, 3], 0.03]],
      ],
      bass: [[[[0, 1], 1]], [[[0, 1], 1]], [[[0, 1], 1]], [[[0, 1], 0.6], [[0, 2], 0.4]]],
    },
    openRate: { bass: [0, 0.003, 0.03, 0.037] },
    groove: {
      kick: [0.845, 0.024, 0.238, 0.071, 0.296, 0.028, 0.198, 0.068, 0.675, 0.028, 0.343, 0.078, 0.296, 0.052, 0.241, 0.041],
      snare: [0.114, 0.053, 0.093, 0.055, 0.745, 0.045, 0.111, 0.106, 0.161, 0.093, 0.136, 0.071, 0.725, 0.055, 0.127, 0.109],
      hat: [0.53, 0.02, 0.48, 0.04, 0.69, 0.04, 0.5, 0.04, 0.63, 0.04, 0.49, 0.04, 0.64, 0.03, 0.45, 0.04], // hat + ride
      crash: [0.245, 0.002, 0.032, 0.005, 0.071, 0.001, 0.035, 0.007, 0.069, 0.004, 0.025, 0.002, 0.076, 0.002, 0.05, 0.003],
    },
    // share of Expert drum gems kept at the same spot, by kind and position (quarter, 8th, 16th)
    keep: [
      { cym: [0.68, 0.2, 0.03], kick: [0.239, 0.029, 0.003], snare: [0.91, 0.26, 0.019], tom: [0.493, 0.175, 0.037] },
      { cym: [0.951, 0.455, 0.064], kick: [0.633, 0.087, 0.023], snare: [0.939, 0.366, 0.04], tom: [0.622, 0.367, 0.064] },
      { cym: [0.961, 0.845, 0.292], kick: [0.78, 0.679, 0.376], snare: [0.957, 0.736, 0.336], tom: [0.878, 0.819, 0.394] },
    ],
    sp: { perMin: 2.7, barsLong: 0.25 },
  };
  /* Genre styles, from 351 genre-tagged human charts in the library (medians vs. all charts):
     style = slider values plus a few switches. rock is the reference. */
  const GENRES = {
    rock: { label: 'Rock', density: 50, chords: 55, sustains: 60, taps: false, opens: false },
    metal: { label: 'Metal', density: 55, chords: 45, sustains: 45, taps: false, opens: true, drumBusy: 0.15 },
    punk: { label: 'Punk', density: 56, chords: 100, sustains: 45, taps: false, opens: false, hopoFewer: true, drumBusy: 0.25 },
    pop: { label: 'Pop', density: 40, chords: 48, sustains: 45, taps: false, opens: false, hopoFewer: true },
    electronic: { label: 'Electronic', density: 50, chords: 30, sustains: 38, taps: true, opens: true, lowerDiffs: 30 },
    hiphop: { label: 'Hip-hop / R&B', density: 27, chords: 45, sustains: 70, taps: false, opens: false, drumBusy: -0.1 },
    funk: { label: 'Funk / Soul / Disco', density: 56, chords: 25, sustains: 30, taps: true, opens: false },
  };
  function genreBucket(g) {
    g = String(g || '').toLowerCase().trim();
    if (!g) return null;
    const rules = [['punk', /punk|^emo\b|\bska\b/], ['metal', /metal|thrash|(?<!break|speed|happy|night|nerd)core\b|djent|(?<!electro[- ]?)industrial/], ['electronic', /electr|edm|house|dubstep|trance|techno|chiptune|drum and bass|dnb|synthwave|trap|mashup|break(beat|core|s)|eurobeat|vocaloid|future|big beat|garage|jungle|idm|^dance$|^edm$/],
      ['hiphop', /hip|rap|r&b|rnb/], ['funk', /funk|disco|soul|motown|jazz/], ['pop', /pop/], ['rock', /rock|grunge|alt|indie|prog|jam|new wave|blues|country|folk|southern|surf|psych/]];
    // tags are often a list ("Electronic, Synthpop, Pop"); the first tag that names a genre decides
    for (const tag of g.split(/[,;/|]+/).map((t) => t.trim()).filter(Boolean)) for (const [k, re] of rules) if (re.test(tag)) return k;
    return null;
  }
  const CHORD_RATE = MODEL.chordRate.guitar;
  const CHORD_SHAPES = MODEL.shapes.guitar;
  function genPatterned(inst, ctx, plan) {
    const { F: Fmix, tm, density, opts } = ctx;
    // a separate stem for this instrument, when there is one, replaces the full mix for everything
    // that decides notes (onsets, pitch, ringing); timing and phrase structure still come from the mix
    const S = (ctx.stems && ctx.stems[inst]) || null;
    // with a stem: bass reads everything from its stem (much cleaner than the mix). Guitar charts follow
    // the band's rhythm more than the isolated guitar, so guitar onsets still come from the mix, but only
    // where the guitar stem is playing, and pitch/ringing come from the stem.
    const stemMode = !S ? 'none' : (isBassInst(inst) || opts.stemOnsets) ? 'full' : 'gate';
    const F = stemMode === 'full' ? S : Fmix;
    const P0 = S || Fmix;
    const dbFloor = F === Fmix ? ctx.dbFloor : stemFloor(F);
    const gateFloor = S ? stemFloor(S) + 6 : -Infinity;
    const isBass = inst === 'bass';
    const sal = salienceEnv(F, inst);
    const delta = 0.04 * Math.pow(2, (50 - density) / 50) * (isBass ? 1.2 : 1);
    const peaks = pickPeaks(sal, F.fps, delta, isBass ? 0.09 : 0.07);
    const pitchArr = isBass ? P0.domBass : P0.domMel;
    const pitchAt = (i) => 12 * (medianAt(pitchArr, i + 1, i + 6) - Math.log2(440)) + 69;
    // raw candidates on the 16th grid
    const cands = [];
    for (const i of peaks) {
      const t = F.t0 + i / F.fps;
      if (t < tm.firstBeatTime - 0.03 || F.rmsDb[i] < dbFloor) continue;
      if (stemMode === 'gate' && Math.max(S.rmsDb[i] ?? -100, S.rmsDb[i + 2] ?? -100) < gateFloor) continue;
      cands.push({ raw: tm.tickOf(t), s: sal[i], i });
    }
    // fill each phrase occurrence's 16th slots
    let ci = 0;
    for (const p of plan.phrases) {
      p.slots = new Map();
      while (ci < cands.length && cands[ci].raw < p.start - 24) ci++;
      for (let k = ci; k < cands.length && cands[k].raw < p.end - 24; k++) {
        const c = cands[k], slot = Math.round((c.raw - p.start) / 48);
        const cur = p.slots.get(slot);
        if (!cur || c.s > cur.s) p.slots.set(slot, c);
      }
    }
    // consensus rhythm per cluster: keep a slot when at least half the repeats have a note there
    const consensus = new Map();
    const allS = [];
    const groups = plan.clusters.map((c) => ({ id: c.id, nBars: c.nBars, members: c.members.slice() }));
    const vote = (members) => {
      const m = members.length, slots = new Map();
      for (const p of members) for (const [s, c] of p.slots) { if (!slots.has(s)) slots.set(s, []); slots.get(s).push(c); }
      return [...slots].filter(([, cs]) => cs.length / m >= 0.5).map(([s]) => s);
    };
    // a repeat must actually contain most of the shared rhythm (within a 16th); otherwise it is charted on its own
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      if (g.members.length < 2) continue;
      const shared = vote(g.members);
      if (shared.length < 2) continue;
      const keep = [], drop = [];
      for (const p of g.members) {
        let hit = 0; for (const s of shared) if (p.slots.has(s) || p.slots.has(s - 1) || p.slots.has(s + 1)) hit++;
        (hit / shared.length >= 0.6 ? keep : drop).push(p);
      }
      if (drop.length && keep.length) { g.members = keep; for (const p of drop) groups.push({ id: 1000 + groups.length, nBars: p.nBars, members: [p] }); }
    }
    for (const cl of groups) {
      const m = cl.members.length, slots = new Map();
      for (const p of cl.members) for (const [s, c] of p.slots) { if (!slots.has(s)) slots.set(s, []); slots.get(s).push(c); }
      const list = [];
      for (const [s, cs] of slots) {
        if (cs.length / m < 0.5) continue;
        const strength = cs.reduce((a, c) => a + c.s, 0) / m;
        const pitches = cs.map((c) => pitchAt(c.i)).filter((v) => isFinite(v)).sort((a, b) => a - b);
        const repC = cs.reduce((a, c) => (c.s > a.s ? c : a));
        const rings = cs.map((c) => ringSec(P0, c.i, 4)).sort((a, b) => a - b);
        list.push({ rel: s * 48, s: strength, pitch: pitches.length ? pitches[pitches.length >> 1] : NaN, i: repC.i, ring: rings[rings.length >> 1] });
        for (let q = 0; q < m; q++) allS.push(strength);
      }
      list.sort((a, b) => a.rel - b.rel);
      consensus.set(cl, list);
    }
    const shift = ((50 - density) / 50) * 20 + (isBass ? 8 : 0);
    const pct = (q) => percentile(allS, q + shift);
    const P = { floor: percentile(allS, 12) };
    const allPitch = []; for (const cl of groups) for (const n of consensus.get(cl)) if (isFinite(n.pitch)) allPitch.push(n.pitch);
    const bassLow = allPitch.length ? percentile(allPitch, 8) : -Infinity;
    // notes-per-second budget for each difficulty (scaled by the density setting)
    const NPS = MODEL.nps[inst].map((v, d) => v * NPS_SCALE[inst] * [1.15, 1.1, 1.05, 1][d]);
    const dens = Math.pow(2, (density - 50) / 50);
    // "Lower difficulties" setting: thins (or fills) Easy/Medium/Hard without touching Expert; Medium moves most
    const lowS = Math.pow(2, (((opts.lowerDiffs ?? 50) - 50) / 50) * 0.8);
    const lowScale = [Math.pow(lowS, 0.4), lowS, Math.pow(lowS, 0.25), 1];
    const chordAmt = (opts.chords ?? 50) / 100, susAmt = (opts.sustains ?? 50) / 100, move = opts.movement ?? 50, seed = opts.seed || 0;
    // sustain cut-off relative to this song: how long notes ring varies a lot between recordings (pads,
    // reverb), so the ringiest notes of this song get sustains rather than everything past a fixed length
    const rings = [];
    for (const cl of groups) for (const n of consensus.get(cl)) for (let q = 0; q < cl.members.length; q++) rings.push(n.ring);
    const ringCutFor = (d) => percentile(rings, Math.max(0, Math.min(100, 100 - 60 * susAmt * [0.55, 0.7, 1, 1][d])));
    const ringCuts = [0, 1, 2, 3].map(ringCutFor);
    const chordP = (base) => percentile(allS, Math.min(100, 100 - (100 - base) * chordAmt * 2));
    const out = {};
    for (const D of DIFFS) out[D.id] = [];
    // how busy the song is on each difficulty's grid (candidate notes per second), so busy bars can go
    // above the average budget (runs, fills) and quiet bars below it, as human charts do
    const onGrid = (D, abs) => !((D.id <= 2 && abs % 96) || (D.id === 0 && abs % RES));
    const actMean = DIFFS.map((D) => {
      let n = 0, sec = 0;
      for (const cl of groups) {
        const list = consensus.get(cl), start0 = cl.members[0].start, m = cl.members.length;
        for (const x of list) if (x.s >= P.floor && onGrid(D, start0 + x.rel)) n += m;
        for (const p of cl.members) sec += tm.tOf(p.end) - tm.tOf(p.start);
      }
      return n / Math.max(1, sec);
    });
    for (const cl of groups) {
      const list = consensus.get(cl), start0 = cl.members[0].start;
      for (const D of DIFFS) {
        // 1) grid for the difficulty, 2) drop very weak hits, 3) keep the strongest notes up to a per-bar budget,
        // 4) rhythm rules that keep lower difficulties readable
        const budget = NPS[D.id] * dens * lowScale[D.id];
        const byBar = new Map();
        for (const n of list) {
          const abs = start0 + n.rel;
          if (D.id <= 2 && abs % 96) continue;
          if (D.id === 0 && abs % RES) continue;
          if (n.s < P.floor) continue;
          const b = Math.floor(n.rel / tm.barLen);
          if (!byBar.has(b)) byBar.set(b, []);
          byBar.get(b).push(n);
        }
        let chosen = [];
        for (const [b, arr] of byBar) {
          const barSec = tm.tOf(start0 + (b + 1) * tm.barLen) - tm.tOf(start0 + b * tm.barLen);
          const busy = arr.length / Math.max(0.5, barSec) / Math.max(0.1, actMean[D.id]);
          const cap = Math.max(1, Math.round(budget * barSec * Math.max(0.5, Math.min(BURST, Math.pow(busy, 1.0)))));
          arr.sort((x, y) => y.s - x.s);
          chosen.push(...arr.slice(0, cap));
        }
        chosen.sort((x, y) => x.rel - y.rel);
        const kept = [];
        let run = 0;
        for (const n of chosen) {
          const last = kept[kept.length - 1];
          const follows = last && n.rel - last.rel === 96;
          const onbeat = (start0 + n.rel) % RES === 0;
          if (D.id === 1) {
            run = follows ? run + 1 : 1;
            if (!onbeat && run > 2) continue;
          } else if (D.id === 0) {
            if (last && n.rel - last.rel < RES) continue;
          }
          kept.push(n);
        }
        const rng = rng32(cl.id * 104729 + D.id * 31 + (isBass ? 17 : 0));
        const cseed = (opts.clusterSeeds && opts.clusterSeeds[cl.members[0].cluster.id]) || 0;
        const lanes = patternFrets(kept, D.K, move, rng, seed + cseed, tm.barLen);
        // chords: the strongest notes (favouring beats and notes with room after them) up to the difficulty's rate
        const chordSet = new Set();
        if (!isBass && chordAmt > 0 && kept.length && CHORD_RATE[D.id] > 0) {
          const rate = Math.min(0.7, CHORD_RATE[D.id] * chordAmt * 2);
          const want = Math.round(rate * kept.length + (rng() - 0.5));
          const sMax = Math.max(...kept.map((n) => n.s)) || 1;
          const ranked = kept.map((n, j) => {
            const nextRel = j + 1 < kept.length ? kept[j + 1].rel : n.rel + RES * 4;
            const onbeat = (start0 + n.rel) % RES === 0;
            return { j, sc: n.s / sMax + (onbeat ? 0.25 : 0) + (nextRel - n.rel >= RES ? 0.15 : 0) };
          }).filter((x) => D.id > 0 || ((start0 + kept[x.j].rel) % RES === 0)).sort((a, b) => b.sc - a.sc);
          for (const x of ranked.slice(0, Math.max(0, want))) chordSet.add(x.j);
        }
        const shapeByLane = new Map();
        const shapeFor = (L, K) => {
          if (!shapeByLane.has(L)) {
            const table = CHORD_SHAPES[D.id];
            let r = rng(), sh = table[0][0];
            for (const [s, w] of table) { if ((r -= w) <= 0) { sh = s; break; } }
            const top = sh[sh.length - 1];
            const base = Math.max(0, Math.min(L, K - 1 - top));
            shapeByLane.set(L, sh.map((o) => base + o));
          }
          return shapeByLane.get(L);
        };
        // open notes (bass, Hard/Expert): the lowest, repeated root notes of the part when the pitch is at the
        // very bottom of the song's range, as charters do for open-string riffs
        const openSet = new Set();
        if (isBass && opts.opens !== false && D.id >= 2) {
          const want = MODEL.openRate.bass[D.id];
          kept.forEach((n, j) => { if (isFinite(n.pitch) && n.pitch <= bassLow && lanes[j] === Math.min(...lanes) && !chordSet.has(j)) openSet.add(j); });
          if (openSet.size > Math.ceil(want * 3 * kept.length)) openSet.clear();
        }
        // taps (guitar, Expert): long fast single-note runs that move around, like a solo or a tapped riff
        const tapSet = new Set();
        if (!isBass && opts.taps && D.id === 3) {
          let a = 0;
          for (let j = 1; j <= kept.length; j++) {
            const fast = j < kept.length && kept[j].rel - kept[j - 1].rel <= 48 && tm.tOf(start0 + kept[j].rel) - tm.tOf(start0 + kept[j - 1].rel) <= 0.13;
            if (!fast) {
              if (j - a >= 6 && new Set(lanes.slice(a, j)).size >= 3) for (let q = a; q < j; q++) if (!chordSet.has(q)) tapSet.add(q);
              a = j;
            }
          }
        }
        const notes = kept.map((n, j) => {
          const next = j + 1 < kept.length ? kept[j + 1].rel : cl.nBars * tm.barLen + tm.barLen;
          const gap = next - n.rel, L = lanes[j], K = D.K;
          const frets = openSet.has(j) ? [-1] : chordSet.has(j) ? shapeFor(L, K) : [L];
          let len = 0;
          if (susAmt > 0) {
            // sustain notes that ring for at least ~half a beat (less with more sustains), leaving a short gap before the next note
            const tN = F.t0 + n.i / F.fps, susT = tm.tickOf(tN + n.ring) - tm.tickOf(tN);
            const clearance = D.id >= 2 ? 48 : 96;
            const ringy = n.ring >= ringCuts[D.id] * (frets.length > 1 ? 0.85 : 1);
            const minLen = 96;
            if (ringy && susT >= RES * 0.4 && gap - clearance >= minLen) { len = Math.floor(Math.min(susT, gap - clearance) / 24) * 24; if (len < minLen) len = 0; }
          }
          return { rel: n.rel, frets, len, tap: tapSet.has(j) };
        });
        for (const p of cl.members) for (const n of notes) {
          const tick = p.start + n.rel;
          if (tick < tm.endTick) out[D.id].push({ tick, frets: n.frets, len: n.len, tap: n.tap, cl: cl.id });
        }
      }
    }
    for (const D of DIFFS) {
      out[D.id].sort((a, b) => a.tick - b.tick);
      enforceRules(out[D.id], D);
      markHopos(out[D.id], opts.hopoFewer ? tm : null);
    }
    return out;
  }
  /* Rock Band authoring rules (C3 guide), applied last so nothing slips through:
     - chord shapes: Easy none; Medium/Hard only 2-note chords, never green+orange (Medium also never
       green+blue or red+orange); Expert 3-note chords never hold both green and orange
     - a sustain ends at least a 1/32 note before the next note starts
     - no sustain shorter than half a beat (human charts: 95% of sustains are at least that long) */
  const FORBID2 = { 1: ['0,3', '0,4', '1,4'], 2: ['0,4'], 3: [] };
  function legalChord(frets, d) {
    const f = Array.from(new Set(frets)).sort((a, b) => a - b);
    if (f.length < 2 || f[0] < 0) return f;
    if (d === 0) return [f[0]];
    if (d <= 2) { const two = f.slice(0, 2); return FORBID2[d].includes(two.join(',')) ? [f[0]] : two; }
    if (f.length > 2 && f.includes(0) && f.includes(4)) return f.filter((x) => x !== 4);
    return f;
  }
  function enforceRules(notes, D) {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      n.frets = legalChord(n.frets, D.id);
      if (n.len) {
        const next = i + 1 < notes.length ? notes[i + 1].tick : Infinity;
        n.len = Math.min(n.len, next - n.tick - 24);
        if (n.len < RES / 2) n.len = 0;
      }
    }
    return notes;
  }
  // HOPO or strum as the game will read the chart: a single note close after a different note becomes a
  // hammer-on/pull-off (gap up to 65 ticks at 192 per beat, the .chart default); taps stay taps
  const HOPO_TICKS = 65;
  // tmFewer (genre style "fewer HOPOs", e.g. punk): natural HOPOs slower than ~8 notes a second are
  // forced to strums, which the writer marks with the .chart force flag
  function markHopos(notes, tmFewer) {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i], p = notes[i - 1];
      n.forceStrum = false;
      if (n.tap) { n.type = 'tap'; continue; }
      const natural = p && n.frets.length === 1 && n.tick - p.tick <= HOPO_TICKS && (p.frets.length !== 1 || p.frets[0] !== n.frets[0]);
      if (natural && tmFewer && tmFewer.tOf(n.tick) - tmFewer.tOf(p.tick) > 0.12) { n.type = 'strum'; n.forceStrum = true; continue; }
      n.type = natural ? 'hopo' : 'strum';
    }
    return notes;
  }
  const NPS_SCALE = { guitar: 1.0, bass: 1.0 };
  const isBassInst = (i) => i === 'bass';
  const BURST = 3;
  function stemFloor(F) { const loud = Array.from(F.rmsDb).filter((v) => v > -80); return loud.length ? percentile(loud, 90) - 30 : -80; }

  // Drums: generate per hit as usual, then vote across repeats of the same phrase group so a repeated
  // groove is charted the same way every time (a pad/cymbal is kept on a 16th slot if half the repeats have it).
  function unifyRepeats(notes, plan, tm) {
    const byPhrase = new Map();
    const starts = plan.phrases.map((p) => p.start);
    let pi = 0;
    const sorted = notes.slice().sort((a, b) => a.tick - b.tick);
    const loose = [];
    for (const n of sorted) {
      while (pi + 1 < plan.phrases.length && plan.phrases[pi + 1].start <= n.tick) pi++;
      const p = plan.phrases[pi];
      if (!p || n.tick < p.start || n.tick >= p.end) { loose.push(n); continue; }
      if (!byPhrase.has(p)) byPhrase.set(p, []);
      byPhrase.get(p).push(n);
    }
    const out = loose.slice();
    for (const cl of plan.clusters) {
      const m = cl.members.length;
      if (m < 2) { for (const p of cl.members) out.push(...(byPhrase.get(p) || [])); continue; }
      const votes = new Map();
      for (const p of cl.members) {
        for (const n of byPhrase.get(p) || []) {
          const rel = n.tick - p.start;
          if (!votes.has(rel)) votes.set(rel, new Map());
          const v = votes.get(rel);
          for (const f of n.frets) v.set('p' + f, (v.get('p' + f) || 0) + 1);
          for (const c of n.cym || []) v.set('c' + c, (v.get('c' + c) || 0) + 1);
        }
      }
      const pattern = [];
      const own = new Map(cl.members.map((p) => [p, new Set((byPhrase.get(p) || []).map((n) => n.tick - p.start))]));
      for (const [rel, v] of votes) {
        const frets = [], cym = [];
        for (const [k, c] of v) if (c / m >= 0.5) (k[0] === 'p' ? frets : cym).push(+k.slice(1));
        const cymOk = cym.filter((c) => frets.includes(c - 64));
        if (frets.length) pattern.push({ rel, frets: frets.sort((a, b) => a - b), cym: cymOk });
      }
      for (const p of cl.members) {
        // only repeats that really play this groove get it; others keep their own hits
        const mine = own.get(p);
        let hit = 0; for (const n of pattern) if (mine.has(n.rel) || mine.has(n.rel - 48) || mine.has(n.rel + 48)) hit++;
        if (pattern.length && hit / pattern.length < 0.6) { out.push(...(byPhrase.get(p) || [])); continue; }
        for (const n of pattern) { const tick = p.start + n.rel; if (tick < tm.endTick) out.push({ tick, frets: n.frets, cym: n.cym, len: 0 }); }
      }
    }
    return out.sort((a, b) => a.tick - b.tick);
  }

  /* ---------- Meter: 3 or 4 beats to the bar ----------
     Each beat gets a small fingerprint (kick/snare/hat/onsets per 16th, plus harmony). Music repeats at the
     bar, so in 3/4 or 6/4 beats 3 and 6 apart look more alike than beats 4 and 8 apart. On 59 songs in 4/4
     the 3-beat score never beat the 4-beat one by more than 0.017, so 0.025 is the bar for switching. */
  function detectMeter(F, T) {
    const p = 60 / T.bpm, beats = [];
    for (let t = T.phase; t < F.dur - p; t += p) beats.push(t);
    if (beats.length < 32) return { beats: 4, score: 0 };
    const V = beats.map((b) => {
      const v = [];
      for (let q = 0; q < 4; q++) {
        const i0 = Math.round((b + (q * p) / 4 - F.t0) * F.fps), i1 = Math.round((b + ((q + 1) * p) / 4 - F.t0) * F.fps);
        let k = 0, sn = 0, hh = 0, fl = 0;
        for (let i = i0; i < i1; i++) { k = Math.max(k, F.fKick[i] || 0); sn = Math.max(sn, F.fSnare[i] || 0); hh = Math.max(hh, F.fHat[i] || 0); fl = Math.max(fl, F.flux[i] || 0); }
        v.push(k, sn, hh, fl);
      }
      const ch = new Array(12).fill(0), i0 = Math.round((b - F.t0) * F.fps), i1 = Math.round((b + p - F.t0) * F.fps);
      for (let i = i0; i < i1; i++) for (let c = 0; c < 12; c++) ch[c] += F.chroma[i * 12 + c] || 0;
      const nrm = Math.hypot(...ch) || 1; for (const c of ch) v.push((0.5 * c) / nrm);
      return v;
    });
    const cs = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return s / Math.sqrt(x * y || 1); };
    const lag = (L) => { let s = 0, c = 0; for (let k = 0; k + L < V.length; k++) { s += cs(V[k], V[k + L]); c++; } return c ? s / c : 0; };
    const s3 = (lag(3) + lag(6)) / 2, s4 = (lag(4) + lag(8)) / 2;
    return { beats: s3 - s4 > 0.025 ? 3 : 4, score: s3 - s4 };
  }

  /* ---------- Whole song ---------- */
  function generate(F, T, opts) {
    const density = opts.density ?? 50;
    let tm, tempoMode = 'steady', autoInfo = null;
    let wantMode = opts.tempoMode;
    if (wantMode === 'auto') { autoInfo = chooseTempoMode(F, T, opts.varBeats); wantMode = autoInfo.mode; }
    const autoMeter = detectMeter(F, T);
    const meter = opts.beatsPerBar ? { beats: +opts.beatsPerBar, score: autoMeter.score, manual: true, auto: autoMeter.beats } : { ...autoMeter, auto: autoMeter.beats };
    const B = meter.beats;
    if (wantMode === 'changing' && opts.varBeats) {
      const shift = (opts.nudgeMs || 0) / 1000;
      const beats = scaleBeats(F, opts.varBeats.beats, opts.tempoScale || 1).map((b) => b + shift).filter((b) => b > 0.02);
      tm = timingFromBeats(beats, trackDownbeats(F, beats, !!opts.oddBars, opts.barPenalty, B), F.dur, B);
      tempoMode = 'changing';
    } else {
      const sb = steadyBeats(T, opts.nudgeMs || 0, F.dur);
      tm = timingFromBeats(sb.beats, B === 4 ? sb.downs : trackDownbeats(F, sb.beats, false, 0, B), F.dur, B);
    }
    const delta = 0.04 * Math.pow(2, (50 - density) / 50);
    const loud = Array.from(F.rmsDb).filter((v) => v > -80);
    const dbFloor = percentile(loud, 90) - 30;
    const pk = {
      guitar: pickPeaks(F.flux, F.fps, delta, 0.07),
      bass: pickPeaks(F.fBass, F.fps, delta * 1.2, 0.09),
      kick: pickPeaks(F.fKick, F.fps, delta * 1.5, 0.08),
      snare: pickPeaks(F.fSnare, F.fps, delta * 1.5, 0.08),
      hat: pickPeaks(F.fHat, F.fps, delta * 1.2, 0.06),
    };
    const stems = {};
    for (const k of ['guitar', 'bass', 'drums']) if (opts.stems && opts.stems[k] && opts.stems[k].nF) stems[k] = opts.stems[k];
    const ctx = { F, tm, density, dbFloor, pk, opts, stems };
    // phrases sit on a steady 8-bar grid (so repeats line up); section names and boundaries come from change points
    const grid8 = Array.from({ length: Math.ceil(tm.bars.length / 8) }, (_, i) => i * 8);
    const segStarts = opts.fixedBlocks ? grid8 : segmentBars(F, tm);
    const blocks = grid8.map((b) => ({ tick: tm.bars[b] })).filter((x) => x.tick !== undefined);
    const plan = phrasePlan(F, tm, blocks.length ? blocks : [{ tick: tm.M0 }], opts.repetition ?? 85);
    const sections = opts.legacySections ? buildSections(F, tm) : nameSections(F, tm, plan, segStarts);
    const tracks = {};
    const repOn = (opts.repetition ?? 85) > 0;
    for (const inst of ['guitar', 'bass', 'drums']) {
      if (!opts.instruments[inst]) continue;
      let byDiff = {};
      if (inst === 'drums') {
        const raw = genDrumsExpert(ctx, sections, plan);
        const strAt = new Map(raw.map((n) => [n.tick, n.str]));
        const ex = repOn ? unifyRepeats(raw, plan, tm) : raw;
        for (const n of ex) n.str = n.str || strAt.get(n.tick) || {};
        byDiff[3] = ex;
        for (const d of [2, 1, 0]) { const r = reduceDrums(ex, d, tm); byDiff[d] = repOn ? unifyRepeats(r, plan, tm) : r; }
        for (const d of [0, 1, 2, 3]) byDiff[d] = byDiff[d].map(({ tick, frets, cym, len }) => ({ tick, frets, cym, len }));
      } else byDiff = genPatterned(inst, ctx, plan);
      const wins = spWindows2(byDiff[3], tm);
      const sp = {};
      for (const D of DIFFS) sp[D.id] = spPhrases(byDiff[D.id], wins);
      tracks[inst] = { notes: byDiff, sp };
      if (inst === 'drums') tracks[inst].fills = drumFills(byDiff, sections, tm, sp);
    }
    const mainTempos = tm.tempos.filter((e) => e.tick >= RES);
    const bpms = mainTempos.map((e) => e.bpm);
    return { tm, sections, tracks, bpm: T.bpm, dur: F.dur, tempoMode, autoMode: autoInfo, stemsUsed: Object.keys(stems), plan: { L: plan.L, phrases: plan.phrases.length, groups: plan.clusters.length, map: plan.phrases.map((p) => ({ start: p.start, g: p.cluster.id, sim: +cosSim(p.vec, p.cluster.centroid).toFixed(2) })), repeated: plan.clusters.filter((c) => c.members.length > 1).length, lagSims: plan.lagSims },
      meter, tempoInfo: { min: Math.min(...bpms), max: Math.max(...bpms), changes: Math.max(0, mainTempos.length - 1), oddBars: tm.sigs.filter((s) => s.tick > 0 && s.num !== 4).length } };
  }

  /* ---------- Stats ---------- */
  function trackStats(notes, sp, tm) {
    if (!notes.length) return { notes: 0, nps: 0, peak: 0, chords: 0, sus: 0, sp: sp.length };
    const ts = notes.map((n) => tm.tOf(n.tick));
    const span = Math.max(1, ts[ts.length - 1] - ts[0]);
    let peak = 0, lo = 0;
    for (let i = 0; i < ts.length; i++) { while (ts[i] - ts[lo] >= 2) lo++; peak = Math.max(peak, (i - lo + 1) / 2); }
    return {
      notes: notes.length, nps: notes.length / span, peak,
      chords: notes.filter((n) => n.frets.length - (n.frets.includes(0) && n.cym ? 1 : 0) > 1).length,
      sus: notes.filter((n) => n.len > 0).length, sp: sp.length,
    };
  }
  function tierFromNps(nps) { return nps < 2 ? 1 : nps < 3 ? 2 : nps < 4 ? 3 : nps < 5 ? 4 : nps < 6.5 ? 5 : 6; }

  /* ---------- Writers ---------- */
  const q = (s) => String(s || '').replace(/["\r\n]/g, "'");
  function writeChart(song, meta, opts) {
    const { tm } = song;
    const L = [];
    L.push('[Song]', '{');
    L.push(`  Name = "${q(meta.title)}"`, `  Artist = "${q(meta.artist)}"`, `  Charter = "${q(meta.charter)}"`);
    L.push(`  Album = "${q(meta.album)}"`, `  Year = ", ${q(meta.year)}"`, '  Offset = 0', `  Resolution = ${RES}`);
    L.push('  Player2 = bass', '  Difficulty = 0', '  PreviewStart = 0', '  PreviewEnd = 0');
    L.push(`  Genre = "${q(meta.genre)}"`, '  MediaType = "cd"');
    if (meta.streams) { for (const [k, v] of Object.entries(meta.streams)) if (v) L.push(`  ${k} = "${q(v)}"`); }
    else L.push(`  MusicStream = "${q(meta.audioName)}"`);
    L.push('}');
    L.push('[SyncTrack]', '{');
    const sync = [];
    for (const s of tm.sigs) sync.push([s.tick, 0, `TS ${s.num}`]);
    for (const t of tm.tempos) sync.push([t.tick, 1, `B ${Math.round(t.bpm * 1000)}`]);
    sync.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const s of sync) L.push(`  ${s[0]} = ${s[2]}`);
    L.push('}');
    L.push('[Events]', '{');
    for (const s of song.sections) L.push(`  ${s.tick} = E "section ${q(s.name)}"`);
    L.push(`  ${tm.endTick} = E "end"`, '}');
    for (const inst of ['guitar', 'bass', 'drums']) {
      const tr = song.tracks[inst];
      if (!tr) continue;
      for (const D of DIFFS) {
        if (!opts.diffs[D.id]) continue;
        const ev = [];
        for (const n of tr.notes[D.id]) {
          for (const f of n.frets) ev.push([n.tick, 0, f < 0 ? 7 : f, `N ${f < 0 ? 7 : f} ${n.len}`]);
          if (n.cym) for (const c of n.cym) ev.push([n.tick, 0, c, `N ${c} 0`]);
          if (n.tap && inst !== 'drums') ev.push([n.tick, 0, 6, 'N 6 0']);
          if (n.forceStrum && inst !== 'drums') ev.push([n.tick, 0, 5, 'N 5 0']);
          if (n.kick2) ev.push([n.tick, 0, 32, 'N 32 0']);
        }
        for (const s of tr.sp[D.id]) ev.push([s.tick, 1, 0, `S 2 ${s.len}`]);
        if (tr.fills && tr.fills[D.id]) for (const f of tr.fills[D.id]) ev.push([f.tick, 1, 1, `S 64 ${f.len}`]);
        ev.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
        L.push(`[${D.key}${TRACK_SUFFIX[inst]}]`, '{');
        for (const e of ev) L.push(`  ${e[0]} = ${e[3]}`);
        L.push('}');
      }
    }
    return L.join('\r\n') + '\r\n';
  }
  function writeIni(song, meta, opts) {
    const tiers = {};
    for (const inst of ['guitar', 'bass', 'drums']) {
      const tr = song.tracks[inst];
      if (!tr) { tiers[inst] = -1; continue; }
      const top = [3, 2, 1, 0].find((d) => opts.diffs[d]);
      const st = trackStats(tr.notes[top], tr.sp[top], song.tm);
      tiers[inst] = tierFromNps(st.nps * (top === 3 ? 1 : top === 2 ? 1.2 : top === 1 ? 1.5 : 2));
    }
    const drop = song.sections.find((s) => s.base === 'Chorus' || s.base === 'Drop');
    const prev = drop ? Math.round(song.tm.tOf(drop.tick) * 1000) : Math.round(song.dur * 300);
    const lines = [
      '[song]', `name = ${meta.title}`, `artist = ${meta.artist}`, `album = ${meta.album}`, `genre = ${meta.genre}`,
      `year = ${meta.year}`, `charter = ${meta.charter}`, `song_length = ${Math.round(song.dur * 1000)}`,
      `preview_start_time = ${prev}`, `diff_guitar = ${tiers.guitar}`, `diff_bass = ${tiers.bass}`,
      `diff_drums = ${tiers.drums}`, 'diff_keys = -1', 'diff_band = -1', 'delay = 0',
    ];
    if (meta.track) lines.push(`album_track = ${meta.track}`);
    if (song.tracks.drums) lines.push('pro_drums = True', 'five_lane_drums = False');
    lines.push('loading_phrase = Auto-generated chart. Polish it in Moonscraper!');
    return lines.join('\r\n') + '\r\n';
  }

  /* ---------- Tags: ID3v1/v2.2–2.4 (MP3, WAV), Vorbis comments (FLAC, OGG, Opus), MP4 atoms (M4A), RIFF INFO (WAV) ---------- */
  const TD = (enc) => { try { return new TextDecoder(enc); } catch (e) { return new TextDecoder('utf-8'); } };
  const latin1 = (b) => TD('latin1').decode(b);
  const utf8 = (b) => TD('utf-8').decode(b);
  const be32 = (u, o) => ((u[o] << 24) >>> 0) + (u[o + 1] << 16) + (u[o + 2] << 8) + u[o + 3];
  const le32 = (u, o) => (u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24)) >>> 0;
  const ascii = (u, o, n) => String.fromCharCode(...u.subarray(o, o + n));
  const imgMime = (b, hint) => {
    if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    return /png/i.test(hint || '') ? 'image/png' : 'image/jpeg';
  };
  const ID3_GENRES = ['Blues','Classic Rock','Country','Dance','Disco','Funk','Grunge','Hip-Hop','Jazz','Metal','New Age','Oldies','Other','Pop','R&B','Rap','Reggae','Rock','Techno','Industrial','Alternative','Ska','Death Metal','Pranks','Soundtrack','Euro-Techno','Ambient','Trip-Hop','Vocal','Jazz+Funk','Fusion','Trance','Classical','Instrumental','Acid','House','Game','Sound Clip','Gospel','Noise','Alternative Rock','Bass','Soul','Punk','Space','Meditative','Instrumental Pop','Instrumental Rock','Ethnic','Gothic','Darkwave','Techno-Industrial','Electronic','Pop-Folk','Eurodance','Dream','Southern Rock','Comedy','Cult','Gangsta','Top 40','Christian Rap','Pop/Funk','Jungle','Native American','Cabaret','New Wave','Psychedelic','Rave','Showtunes','Trailer','Lo-Fi','Tribal','Acid Punk','Acid Jazz','Polka','Retro','Musical','Rock & Roll','Hard Rock'];

  function parseID3v2(u, base) {
    const out = {};
    if (u.length < base + 10 || ascii(u, base, 3) !== 'ID3') return null;
    const ver = u[base + 3], flags = u[base + 5];
    const ss = (o) => ((u[o] & 0x7f) << 21) | ((u[o + 1] & 0x7f) << 14) | ((u[o + 2] & 0x7f) << 7) | (u[o + 3] & 0x7f);
    const size = ss(base + 6);
    const end = Math.min(u.length, base + 10 + size);
    let p = base + 10;
    if (ver >= 3 && flags & 0x40) p += ver === 4 ? ss(p) : be32(u, p) + 4;
    const dec = (enc, b) => {
      if (enc === 1) return TD('utf-16').decode(b);
      if (enc === 2) return TD('utf-16be').decode(b);
      if (enc === 3) return utf8(b);
      return latin1(b);
    };
    const clean = (s) => s.replace(/^﻿/, '').split('\u0000').filter(Boolean).join('/').trim();
    const v22 = ver === 2;
    const map = v22
      ? { TT2: 'title', TP1: 'artist', TP2: 'albumArtist', TAL: 'album', TYE: 'year', TCO: 'genre', TRK: 'track' }
      : { TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album', TYER: 'year', TDRC: 'year', TDOR: 'year', TCON: 'genre', TRCK: 'track' };
    const hdr = v22 ? 6 : 10;
    while (p + hdr <= end) {
      const id = ascii(u, p, v22 ? 3 : 4);
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const fs = v22 ? (u[p + 3] << 16) | (u[p + 4] << 8) | u[p + 5] : ver === 4 ? ss(p + 4) : be32(u, p + 4);
      if (fs <= 0 || p + hdr + fs > end + 4) break;
      const fflags = v22 ? 0 : u[p + 9];
      let body = u.subarray(p + hdr, Math.min(end, p + hdr + fs));
      if (ver === 4 && fflags & 0x01) body = body.subarray(4); // data length indicator
      const key = map[id];
      if (key && body.length > 1 && !out[key]) { const v = clean(dec(body[0], body.subarray(1))); if (v) out[key] = v; }
      const isPic = v22 ? id === 'PIC' : id === 'APIC';
      if (isPic && body.length > 6) {
        const enc = body[0];
        let i = 1, mimeHint;
        if (v22) { mimeHint = latin1(body.subarray(1, 4)); i = 4; }
        else { while (i < body.length && body[i] !== 0) i++; mimeHint = latin1(body.subarray(1, i)); i++; }
        const ptype = body[i]; i++;
        if (enc === 1 || enc === 2) { while (i + 1 < body.length && !(body[i] === 0 && body[i + 1] === 0)) i += 2; i += 2; }
        else { while (i < body.length && body[i] !== 0) i++; i++; }
        if (i < body.length && (!out.art || ptype === 3)) { const b = body.slice(i); out.art = { mime: imgMime(b, mimeHint), bytes: b }; }
      }
      p += hdr + fs;
    }
    return out;
  }
  function parseID3v1(u) {
    if (u.length < 128) return null;
    const o = u.length - 128;
    if (ascii(u, o, 3) !== 'TAG') return null;
    const s = (a, n) => latin1(u.subarray(o + a, o + a + n)).split('\u0000')[0].trim();
    const out = { title: s(3, 30), artist: s(33, 30), album: s(63, 30), year: s(93, 4) };
    if (u[o + 125] === 0 && u[o + 126]) out.track = String(u[o + 126]);
    if (ID3_GENRES[u[o + 127]]) out.genre = ID3_GENRES[u[o + 127]];
    return out;
  }
  function parsePictureBlock(b) {
    // FLAC METADATA_BLOCK_PICTURE layout (also used base64-encoded inside Ogg comments)
    let o = 0;
    const type = be32(b, o); o += 4;
    const ml = be32(b, o); o += 4; const mime = latin1(b.subarray(o, o + ml)); o += ml;
    const dl = be32(b, o); o += 4 + dl;
    o += 16;
    const len = be32(b, o); o += 4;
    if (o + len > b.length) return null;
    const bytes = b.slice(o, o + len);
    return { type, art: { mime: imgMime(bytes, mime), bytes } };
  }
  function vorbisComments(b, out) {
    let o = 0;
    const vl = le32(b, o); o += 4 + vl;
    const n = le32(b, o); o += 4;
    const map = { TITLE: 'title', ARTIST: 'artist', ALBUMARTIST: 'albumArtist', 'ALBUM ARTIST': 'albumArtist', ALBUM: 'album', DATE: 'year', YEAR: 'year', ORIGINALDATE: 'year', GENRE: 'genre', TRACKNUMBER: 'track' };
    for (let i = 0; i < n && o + 4 <= b.length; i++) {
      const l = le32(b, o); o += 4;
      const s = utf8(b.subarray(o, o + l)); o += l;
      const eq = s.indexOf('='); if (eq < 0) continue;
      const k = s.slice(0, eq).toUpperCase(), v = s.slice(eq + 1).trim();
      if (map[k] && v && !out[map[k]]) out[map[k]] = v;
      if (k === 'METADATA_BLOCK_PICTURE' || k === 'COVERART') {
        try {
          const raw = Uint8Array.from(atob(v.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
          const pic = k === 'COVERART' ? { type: 3, art: { mime: imgMime(raw), bytes: raw } } : parsePictureBlock(raw);
          if (pic && (!out.art || pic.type === 3)) out.art = pic.art;
        } catch (e) {}
      }
    }
  }
  function parseFLAC(u) {
    let o = 0;
    if (ascii(u, 0, 3) === 'ID3') o = 10 + (((u[6] & 0x7f) << 21) | ((u[7] & 0x7f) << 14) | ((u[8] & 0x7f) << 7) | (u[9] & 0x7f));
    if (ascii(u, o, 4) !== 'fLaC') return null;
    o += 4;
    const out = {};
    for (;;) {
      if (o + 4 > u.length) break;
      const last = u[o] & 0x80, type = u[o] & 0x7f, len = (u[o + 1] << 16) | (u[o + 2] << 8) | u[o + 3];
      const b = u.subarray(o + 4, o + 4 + len);
      if (type === 4) vorbisComments(b, out);
      if (type === 6) { const pic = parsePictureBlock(b); if (pic && (!out.art || pic.type === 3)) out.art = pic.art; }
      o += 4 + len;
      if (last) break;
    }
    return out;
  }
  function parseOgg(u) {
    // collect the first logical stream's packets until the comment header is complete
    if (ascii(u, 0, 4) !== 'OggS') return null;
    let o = 0, serial = null, packets = [], cur = [], need = 2;
    while (o + 27 <= u.length && packets.length < need) {
      if (ascii(u, o, 4) !== 'OggS') break;
      const segs = u[o + 26], ser = le32(u, o + 14);
      const table = u.subarray(o + 27, o + 27 + segs);
      let p = o + 27 + segs;
      if (serial === null) serial = ser;
      for (const l of table) {
        if (ser === serial) cur.push(u.subarray(p, p + l));
        p += l;
        if (ser === serial && l < 255) {
          const tot = cur.reduce((a, x) => a + x.length, 0), pk = new Uint8Array(tot);
          let q = 0; for (const x of cur) { pk.set(x, q); q += x.length; }
          packets.push(pk); cur = [];
          if (packets.length >= need) break;
        }
      }
      o = p;
      if (packets.length > 6) break;
    }
    const pk = packets[1];
    if (!pk) return {};
    const out = {};
    if (ascii(pk, 1, 6) === 'vorbis' && pk[0] === 3) vorbisComments(pk.subarray(7), out);
    else if (ascii(pk, 0, 8) === 'OpusTags') vorbisComments(pk.subarray(8), out);
    return out;
  }
  function parseMP4(u) {
    const out = {};
    const walk = (s, e, depth) => {
      let o = s;
      while (o + 8 <= e) {
        let size = be32(u, o); const type = ascii(u, o + 4, 4);
        let hdr = 8;
        if (size === 1) { size = be32(u, o + 12) + be32(u, o + 8) * 4294967296; hdr = 16; }
        else if (size === 0) size = e - o;
        if (size < hdr || o + size > e) break;
        const cs = o + hdr, ce = o + size;
        if (type === 'moov' || type === 'udta' || type === 'ilst' || (type === 'trak' && false)) walk(cs, ce, depth + 1);
        else if (type === 'meta') walk(cs + 4, ce, depth + 1);
        else if (depth >= 3 && (type.charCodeAt(0) === 0xa9 || ['aART', 'covr', 'trkn', 'gnre'].includes(type))) {
          // the value lives in a child 'data' atom: 8-byte header, 4 bytes type/flags, 4 bytes locale
          let d = cs;
          while (d + 16 <= ce) {
            const ds = be32(u, d);
            if (ds < 16 || d + ds > ce) break;
            if (ascii(u, d + 4, 4) === 'data') {
              const dtype = be32(u, d + 8) & 0xffffff, val = u.subarray(d + 16, d + ds);
              const key = { '©nam': 'title', '©ART': 'artist', aART: 'albumArtist', '©alb': 'album', '©day': 'year', '©gen': 'genre' }[type];
              if (key && !out[key]) out[key] = utf8(val).trim();
              if (type === 'trkn' && val.length >= 4 && !out.track) { const n = (val[2] << 8) | val[3]; if (n) out.track = String(n); }
              if (type === 'gnre' && val.length >= 2 && !out.genre) out.genre = ID3_GENRES[((val[0] << 8) | val[1]) - 1] || '';
              if (type === 'covr' && !out.art) { const b = val.slice(); out.art = { mime: dtype === 14 ? 'image/png' : imgMime(b), bytes: b }; }
            }
            d += ds;
          }
        }
        o += size;
      }
    };
    walk(0, u.length, 0);
    return out;
  }
  function parseWAV(u) {
    if (ascii(u, 0, 4) !== 'RIFF' || ascii(u, 8, 4) !== 'WAVE') return null;
    const out = {};
    let o = 12;
    while (o + 8 <= u.length) {
      const id = ascii(u, o, 4), size = le32(u, o + 4);
      const b = u.subarray(o + 8, Math.min(u.length, o + 8 + size));
      if (id === 'LIST' && ascii(b, 0, 4) === 'INFO') {
        const map = { INAM: 'title', IART: 'artist', IPRD: 'album', ICRD: 'year', IGNR: 'genre', ITRK: 'track', IPRT: 'track' };
        let q = 4;
        while (q + 8 <= b.length) {
          const sid = ascii(b, q, 4), sl = le32(b, q + 4);
          const v = utf8(b.subarray(q + 8, q + 8 + sl)).split('\u0000')[0].trim();
          if (map[sid] && v && !out[map[sid]]) out[map[sid]] = v;
          q += 8 + sl + (sl & 1);
        }
      } else if (id === 'id3 ' || id === 'ID3 ') {
        const t = parseID3v2(b, 0);
        if (t) for (const k in t) if (!out[k]) out[k] = t[k];
      }
      o += 8 + size + (size & 1);
    }
    return out;
  }

  // Read whatever tags the file carries. Returns {title, artist, album, year, genre, track, art, found}.
  function parseTags(buf, ext) {
    const u = new Uint8Array(buf);
    let t = null;
    try {
      if (ascii(u, 0, 4) === 'fLaC' || (ext === 'flac')) t = parseFLAC(u);
      else if (ascii(u, 0, 4) === 'OggS') t = parseOgg(u);
      else if (ascii(u, 4, 4) === 'ftyp') t = parseMP4(u);
      else if (ascii(u, 0, 4) === 'RIFF') t = parseWAV(u);
      else {
        t = parseID3v2(u, 0) || {};
        const v1 = parseID3v1(u);
        if (v1) for (const k in v1) if (v1[k] && !t[k]) t[k] = v1[k];
      }
    } catch (e) { t = null; }
    t = t || {};
    if (!t.artist && t.albumArtist) t.artist = t.albumArtist;
    if (t.year) t.year = (String(t.year).match(/\d{4}/) || [''])[0];
    if (t.track) t.track = (String(t.track).match(/\d+/) || [''])[0].replace(/^0+(?=\d)/, '');
    if (t.genre) {
      let g = t.genre.trim();
      const m = g.match(/^\((\d+)\)(.*)$/) || g.match(/^(\d+)$/);
      if (m) g = (m[2] && m[2].trim()) || ID3_GENRES[+m[1]] || '';
      if (/no genre|unknown|^other$/i.test(g)) g = '';
      t.genre = g;
    }
    for (const k of ['title', 'artist', 'album', 'year', 'genre', 'track']) if (typeof t[k] === 'string') t[k] = t[k].replace(/[\u0000-\u001f]/g, '').trim();
    t.found = ['title', 'artist', 'album', 'year', 'genre', 'track'].filter((k) => t[k]).concat(t.art ? ['art'] : []);
    delete t.albumArtist;
    return t;
  }

  /* ---------- WAV encoder ---------- */
  function encodeWav(buffer) {
    const ch = Math.min(2, buffer.numberOfChannels), sr = buffer.sampleRate, n = buffer.length;
    const data = new DataView(new ArrayBuffer(44 + n * ch * 2));
    const w = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); data.setUint32(4, 36 + n * ch * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
    data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true);
    data.setUint16(34, 16, true); w(36, 'data'); data.setUint32(40, n * ch * 2, true);
    const chans = []; for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { const v = Math.max(-1, Math.min(1, chans[c][i])); data.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true); o += 2; }
    return data.buffer;
  }

  G.Charter = { ANALYSIS_VERSION: 'a2', MODEL, GENRES, genreBucket, markHopos, _int: { pickPeaks, percentile, snapOnsets }, chooseTempoMode, RES, DIFFS, analyze, detectTempo, trackTempoChanges, generate, trackStats, writeChart, writeIni, parseTags, encodeWav };
})(typeof window !== 'undefined' ? window : globalThis);
