/**
 * NovaBench 3D — Telemetry, GPU Timer, Scoring & Comparison Codec (v3)
 *
 * Measurement model:
 *  - Frames are rendered offscreen, K per display refresh, so the GPU never waits for VSync.
 *    Every frame has its own EXT_disjoint_timer_query_webgl2 sample (exact GPU frame time).
 *  - Per-frame series = GPU timer (fallback: refresh interval / K when no timer).
 *  - Avg FPS, 1% Low (CapFrameX: mean of the worst 1% of frames), 1% Low by time (worst
 *    frames covering 1% of the time — not biased towards the faster card), stutter time
 *    (CapFrameX: frame > 2.5x moving average), time beyond 33.3 ms (The Tech Report).
 *  - GPU busy % = GPU time / wall time: < 90% means something other than the GPU limited it.
 *  - Display-refresh gaps > max(100 ms, 4x median) are stalls outside the GPU timer.
 * Buffers are pre-allocated once; queries and profiler records are pooled (no GC in the loop).
 */

import {
  MAX_PHASE_FRAMES,
  MAX_PHASE_RAFS,
  BENCH_VERSION,
  COMPARE_PREFIX,
  STUTTER_FACTOR,
  STUTTER_WINDOW,
  STUTTER_MIN_EXTRA_MS,
  STALL_MIN_MS,
  BEYOND_MS,
  KNEE_SCORE_RATIO,
  KNEE_LOW_RATIO,
  KNEE_STUTTER_PCT,
  MODERN_STEPS_GB,
  RECOVER_RATIO
} from './config.js?v=3.3.1';

const QUERY_RING = 64; // >= MAX_FRAMES_PER_RAF x frames of GPU latency

/** Ring of TIME_ELAPSED queries (pooled), never stalls the pipeline. */
export class GpuTimerRing {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.enabled = Boolean(this.ext);
    this.ringQ = new Array(QUERY_RING).fill(null);
    this.ringTag = new Float64Array(QUERY_RING);
    this.head = 0; // oldest pending
    this.count = 0;
    this.free = [];
    this.activeQuery = null;
    this.activeTag = 0;
    this.lastDisjoint = false;
    this.discarded = 0;
    this.skipped = 0;
    this._rollBuf = new Float32Array(32);
    this._rollHead = 0;
    this._rollCount = 0;
  }

  _acquire() {
    return this.free.length > 0 ? this.free.pop() : this.gl.createQuery();
  }

  begin(tag) {
    if (!this.enabled || this.activeQuery) return;
    if (this.count >= QUERY_RING) {
      this.skipped++;
      return;
    }
    const q = this._acquire();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.activeQuery = q;
    this.activeTag = tag;
  }

  end() {
    if (!this.enabled || !this.activeQuery) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    const slot = (this.head + this.count) % QUERY_RING;
    this.ringQ[slot] = this.activeQuery;
    this.ringTag[slot] = this.activeTag;
    this.count++;
    this.activeQuery = null;
  }

  /**
   * Non-blocking poll; onSample(ms, tag) for every finished query, in order. Reads
   * GPU_DISJOINT_EXT once per call and exposes it as `lastDisjoint` for the PassProfiler.
   */
  poll(onSample) {
    this.lastDisjoint = false;
    if (!this.enabled) return;
    const gl = this.gl;
    if (gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
      this.lastDisjoint = true;
      this.discarded += this.count;
      this._dropPending();
      return;
    }
    while (this.count > 0) {
      const q = this.ringQ[this.head];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      const tag = this.ringTag[this.head];
      this.ringQ[this.head] = null;
      this.free.push(q);
      this.head = (this.head + 1) % QUERY_RING;
      this.count--;
      if (ns > 0 && ns < 1e10) {
        const ms = ns * 1e-6;
        this._rollBuf[this._rollHead] = ms;
        this._rollHead = (this._rollHead + 1) & 31;
        if (this._rollCount < 32) this._rollCount++;
        if (onSample) onSample(ms, tag);
      }
    }
  }

  getRollingGpuMs() {
    if (this._rollCount === 0) return NaN;
    let sum = 0;
    for (let i = 0; i < this._rollCount; i++) sum += this._rollBuf[i];
    return sum / this._rollCount;
  }

  _dropPending() {
    while (this.count > 0) {
      this.free.push(this.ringQ[this.head]);
      this.ringQ[this.head] = null;
      this.head = (this.head + 1) % QUERY_RING;
      this.count--;
    }
    this.head = 0;
  }

  /** Drops in-flight queries (phase change). Counters survive until resetCounters(). */
  reset() {
    if (!this.enabled) return;
    if (this.activeQuery) {
      try {
        this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      } catch {
        // context lost
      }
      this.free.push(this.activeQuery);
      this.activeQuery = null;
    }
    this._dropPending();
    this._rollHead = 0;
    this._rollCount = 0;
  }

  resetCounters() {
    this.discarded = 0;
    this.skipped = 0;
  }
}

export const PASS_NAMES = ['shadow', 'prepass', 'gbuffer', 'ssao', 'gi', 'lighting', 'vol', 'ssr', 'taa', 'mblur', 'bloom', 'post'];
const PASS_LABELS = ['тіні', 'pre-pass', 'G-buffer', 'SSAO', 'GI', 'освітлення', "об'єм. світло", 'SSR', 'TAA/апскейл', 'motion blur', 'bloom', 'тонмап+FXAA/різкість'];
const MAX_PENDING_PROFILES = 3;

/**
 * Per-pass GPU timing on every Nth frame (sequential TIME_ELAPSED queries replace the whole-
 * frame query of that frame; the pass sum is fed back as the frame's GPU sample).
 */
export class PassProfiler {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.enabled = Boolean(this.ext);
    this.pending = [];
    this.recordPool = [];
    this.freeQueries = [];
    this.cur = null;
    this.curPass = -1;
    this.sums = new Float64Array(PASS_NAMES.length);
    this.tmp = new Float64Array(PASS_NAMES.length);
    this.count = 0;
  }

  get canBegin() {
    return this.enabled && !this.cur && this.pending.length < MAX_PENDING_PROFILES;
  }

  beginFrame(tag) {
    const rec = this.recordPool.pop() || { qs: new Array(PASS_NAMES.length).fill(null), tag: 0 };
    rec.qs.fill(null);
    rec.tag = tag;
    this.cur = rec;
    this.curPass = -1;
  }

  /** Called by the pipeline at the start of each pass. */
  mark(passIdx) {
    if (!this.cur) return;
    const gl = this.gl;
    if (this.curPass >= 0) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.curPass = -1;
    const q = this.freeQueries.pop() || gl.createQuery();
    if (!q) return;
    this.cur.qs[passIdx] = q;
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.curPass = passIdx;
  }

  endFrame() {
    if (!this.cur) return;
    if (this.curPass >= 0) this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.cur);
    this.cur = null;
    this.curPass = -1;
  }

  _recycle(rec) {
    for (let i = 0; i < rec.qs.length; i++) {
      if (rec.qs[i]) this.freeQueries.push(rec.qs[i]);
      rec.qs[i] = null;
    }
    this.recordPool.push(rec);
  }

  poll(disjoint, onTotal) {
    if (!this.enabled || this.pending.length === 0) return;
    const gl = this.gl;
    if (disjoint) {
      this._dropPending();
      return;
    }
    while (this.pending.length > 0) {
      const rec = this.pending[0];
      let ready = true;
      for (const q of rec.qs) {
        if (q && !gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
          ready = false;
          break;
        }
      }
      if (!ready) break;
      let total = 0;
      for (let i = 0; i < rec.qs.length; i++) {
        const q = rec.qs[i];
        const ms = q ? gl.getQueryParameter(q, gl.QUERY_RESULT) * 1e-6 : 0;
        this.tmp[i] = ms;
        total += ms;
      }
      this.pending.shift();
      const tag = rec.tag;
      this._recycle(rec);
      if (total > 0 && total < 10000) {
        for (let i = 0; i < this.tmp.length; i++) this.sums[i] += this.tmp[i];
        this.count++;
        if (onTotal) onTotal(total, tag);
      }
    }
  }

  /** Average ms per pass since the last call (null if none), then resets. */
  takeAverages() {
    if (this.count === 0) return null;
    const out = { frames: this.count };
    for (let i = 0; i < PASS_NAMES.length; i++) {
      out[PASS_NAMES[i]] = Math.round((this.sums[i] / this.count) * 100) / 100;
    }
    this.sums.fill(0);
    this.count = 0;
    return out;
  }

  _dropPending() {
    for (const rec of this.pending) this._recycle(rec);
    this.pending.length = 0;
  }

  reset() {
    if (!this.enabled) return;
    if (this.cur) {
      if (this.curPass >= 0) {
        try {
          this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
        } catch {
          // context lost
        }
      }
      this._recycle(this.cur);
      this.cur = null;
      this.curPass = -1;
    }
    this._dropPending();
    this.sums.fill(0);
    this.count = 0;
  }
}

export function formatPassBreakdown(passMs) {
  if (!passMs) return null;
  let total = 0;
  const parts = PASS_NAMES.map((n, i) => {
    total += passMs[n] || 0;
    return `${PASS_LABELS[i]} ${(passMs[n] || 0).toFixed(1)}`;
  });
  return `${parts.join(' · ')} = ${total.toFixed(1)} мс`;
}

/**
 * Statistics of a per-frame series (ms, in frame order). `scratch` is reused for sorting.
 * O(n log n) for the sort + O(n) for everything else.
 */
function seriesStats(buf, n, scratch) {
  const s = scratch.subarray(0, n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    s[i] = buf[i];
    sum += buf[i];
  }
  s.sort(); // typed-array sort is numeric
  const worstCountFps = (frac) => {
    const c = Math.max(1, Math.ceil(n * frac));
    let acc = 0;
    for (let i = n - c; i < n; i++) acc += s[i];
    return (1000 * c) / acc;
  };
  // Worst frames covering `frac` of the total time
  const worstTimeFps = (frac) => {
    const target = sum * frac;
    let acc = 0;
    let c = 0;
    for (let i = n - 1; i >= 0 && acc < target; i--) {
      acc += s[i];
      c++;
    }
    return (1000 * c) / acc;
  };

  // CapFrameX stutter: frame > factor x moving average of the previous window (running sum)
  let win = 0;
  let stutterMs = 0;
  let stutterFrames = 0;
  let beyondMs = 0;
  for (let i = 0; i < n; i++) {
    const v = buf[i];
    if (i >= 8) {
      const avg = win / Math.min(i, STUTTER_WINDOW);
      if (v > avg * STUTTER_FACTOR && v > avg + STUTTER_MIN_EXTRA_MS) {
        stutterMs += v;
        stutterFrames++;
      }
    }
    if (v > BEYOND_MS) beyondMs += v - BEYOND_MS;
    win += v;
    if (i >= STUTTER_WINDOW) win -= buf[i - STUTTER_WINDOW];
  }

  const avgMs = sum / n;
  return {
    sumMs: sum,
    avgMs,
    avgFps: 1000 / avgMs,
    medianMs: s[Math.floor(n * 0.5)],
    p99Ms: s[Math.min(n - 1, Math.floor(n * 0.99))],
    maxMs: s[n - 1],
    low1Fps: worstCountFps(0.01),
    low01Fps: worstCountFps(0.001),
    low1TimeFps: worstTimeFps(0.01),
    stutterPct: (stutterMs / sum) * 100,
    stutterFrames,
    beyondPct: (beyondMs / sum) * 100
  };
}

/** 1% Low by time of buf[start..end) — used for first/second half of a phase. */
function low1TimeRange(buf, start, end, scratch) {
  const n = end - start;
  if (n < 20) return NaN;
  const s = scratch.subarray(0, n);
  s.set(buf.subarray(start, end));
  s.sort();
  let sum = 0;
  for (let i = 0; i < n; i++) sum += s[i];
  const target = sum * 0.01;
  let acc = 0;
  let c = 0;
  for (let i = n - 1; i >= 0 && acc < target; i--) {
    acc += s[i];
    c++;
  }
  return (1000 * c) / acc;
}

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

export class MetricsRecorder {
  constructor() {
    this.gpuBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.wallEqBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.rafBuf = new Float32Array(MAX_PHASE_RAFS);
    this.sortScratch = new Float32Array(Math.max(MAX_PHASE_FRAMES, MAX_PHASE_RAFS));

    this.sparkSize = 240;
    this.sparkBuf = new Float32Array(this.sparkSize);
    this.sparkHead = 0;
    this.sparkCount = 0;

    this.timeline = [];
    this.phaseResults = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;
    this.serial = 0;
    this.currentPhase = null;
    this.timerEnabled = false;
    this._resetPhaseBuffers();
  }

  resetRun(timerEnabled) {
    this.phaseResults = [];
    this.timeline = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;
    this.timerEnabled = Boolean(timerEnabled);
    this.sparkBuf.fill(0);
    this.sparkHead = 0;
    this.sparkCount = 0;
    this.currentPhase = null;
    this._resetPhaseBuffers();
  }

  _resetPhaseBuffers() {
    this.frameCount = 0; // frames rendered in the measured window
    this.gpuCount = 0;
    this.gpuSumMs = 0;
    this.wallEqCount = 0;
    this.rafCount = 0;
    this.measuredWallMs = 0;
    this.settled = false;
    this.firstScoredSerial = Infinity;
    this.overflow = false;
  }

  beginPhase(phaseDef) {
    this.currentPhase = phaseDef;
    this._resetPhaseBuffers();
  }

  /** Measurement window starts with the next frame (called by the runner at settle time). */
  markSettled() {
    if (this.settled || !this.currentPhase || !this.currentPhase.scored) return;
    this.settled = true;
    this.firstScoredSerial = this.serial;
  }

  get isSettled() {
    return this.settled;
  }

  /** Tag for the frame about to be rendered; counts it if inside the measured window. */
  nextFrameTag() {
    const tag = this.serial++;
    if (this.settled) this.frameCount++;
    return tag;
  }

  _spark(ms) {
    this.sparkBuf[this.sparkHead] = ms;
    this.sparkHead = (this.sparkHead + 1) % this.sparkSize;
    if (this.sparkCount < this.sparkSize) this.sparkCount++;
  }

  /** One call per display refresh: wall delta (ms) and frames rendered in it. */
  recordRaf(wallMs, framesInRaf) {
    const perFrame = wallMs / Math.max(1, framesInRaf);
    if (!this.timerEnabled) for (let i = 0; i < framesInRaf; i++) this._spark(perFrame);
    if (!this.settled) return;
    if (this.rafCount < MAX_PHASE_RAFS) this.rafBuf[this.rafCount++] = wallMs;
    else this.overflow = true;
    this.measuredWallMs += wallMs;
    for (let i = 0; i < framesInRaf; i++) {
      if (this.wallEqCount < MAX_PHASE_FRAMES) this.wallEqBuf[this.wallEqCount++] = perFrame;
      else this.overflow = true;
    }
  }

  recordGpuSample(gpuMs, tag) {
    if (!(gpuMs > 0)) return;
    this._spark(gpuMs);
    if (!this.settled || tag < this.firstScoredSerial) return;
    if (this.gpuCount < MAX_PHASE_FRAMES) {
      this.gpuBuf[this.gpuCount++] = gpuMs;
      this.gpuSumMs += gpuMs;
    } else {
      this.overflow = true;
    }
  }

  /** Rolling stats of the last ~60 frames for the 4 Hz HUD. */
  getLiveSnapshot() {
    const n = Math.min(this.sparkCount, 60);
    if (n === 0) return { fps: 0, ms: 0, minFps: 0 };
    let sum = 0;
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const v = this.sparkBuf[(this.sparkHead - 1 - i + this.sparkSize) % this.sparkSize];
      sum += v;
      if (v > worst) worst = v;
    }
    const avgMs = sum / n;
    return { fps: avgMs > 0 ? 1000 / avgMs : 0, ms: avgMs, minFps: worst > 0 ? 1000 / worst : 0 };
  }

  /**
   * Finalizes the current scored phase. Always clears `currentPhase`, so a second call
   * (e.g. OOM while entering the next phase) can never duplicate a result.
   */
  finishPhase({ workingMB, allocMB, framesPerRaf, abortedReason = null, passMs = null }) {
    const phase = this.currentPhase;
    this.currentPhase = null;
    if (!phase || !phase.scored) return null;

    const base = {
      id: phase.id,
      kind: phase.kind,
      index: phase.index,
      name: phase.name,
      shortName: phase.shortName,
      hotGB: phase.hotGB,
      workingMB,
      allocMB,
      framesPerRaf,
      frames: this.frameCount,
      gpuFrames: this.gpuCount,
      durationMs: Math.round(this.measuredWallMs),
      overflow: this.overflow,
      abortedReason,
      passMs
    };

    const useGpu = this.gpuCount >= 20 && this.gpuCount >= 0.5 * this.frameCount;
    const n = useGpu ? this.gpuCount : this.wallEqCount;
    if (n < 5 || this.measuredWallMs <= 0) {
      const empty = Object.assign(base, {
        timing: 'none', avgFps: 0, avgMs: 0, medianMs: 0, p99Ms: 0, maxMs: 0, low1Fps: 0,
        low01Fps: 0, low1TimeFps: 0, stutterPct: 0, beyondPct: 0, stalls: 0, stallsPerMin: 0,
        busyPct: null, gpuCoverage: 0, score: 0
      });
      this.phaseResults.push(empty);
      return empty;
    }

    const st = seriesStats(useGpu ? this.gpuBuf : this.wallEqBuf, n, this.sortScratch);
    // Temporary (loading right after the step starts) vs permanent stutter
    const half = Math.floor(n / 2);
    const low1First = low1TimeRange(useGpu ? this.gpuBuf : this.wallEqBuf, 0, half, this.sortScratch);
    const low1Second = low1TimeRange(useGpu ? this.gpuBuf : this.wallEqBuf, half, n, this.sortScratch);
    const ser = useGpu ? this.gpuBuf : this.wallEqBuf;
    let sumFirst = 0;
    for (let i = 0; i < half; i++) sumFirst += ser[i];
    const avgFpsFirst = half > 0 ? (1000 * half) / sumFirst : NaN;
    const avgFpsSecond = n - half > 0 ? (1000 * (n - half)) / (st.sumMs - sumFirst) : NaN;

    // Stalls: display-refresh gaps far above the typical one (outside the GPU timer)
    let stalls = 0;
    if (this.rafCount >= 5) {
      const r = this.sortScratch.subarray(0, this.rafCount);
      r.set(this.rafBuf.subarray(0, this.rafCount));
      r.sort();
      const thr = Math.max(STALL_MIN_MS, 4 * r[Math.floor(this.rafCount / 2)]);
      for (let i = 0; i < this.rafCount; i++) if (this.rafBuf[i] > thr) stalls++;
    }
    const minutes = Math.max(this.measuredWallMs / 60000, 1e-6);
    const stallsPerMin = stalls / minutes;

    // GPU busy: mean GPU frame time x frames rendered / wall time of the window
    const busyPct = this.gpuCount > 0
      ? Math.min(100, ((this.gpuSumMs / this.gpuCount) * this.frameCount / this.measuredWallMs) * 100)
      : null;

    const mult = Math.min(1, Math.max(0.5, 1 - st.stutterPct / 25 - stallsPerMin / 60));
    const score = (0.5 * st.avgFps + 0.5 * st.low1TimeFps) * mult;

    // ~100 timeline points per phase (avg + max per bucket, frame order)
    const series = useGpu ? this.gpuBuf : this.wallEqBuf;
    const buckets = Math.min(100, n);
    const step = n / buckets;
    for (let b = 0; b < buckets; b++) {
      const start = Math.floor(b * step);
      const end = Math.min(n, Math.floor((b + 1) * step));
      let bSum = 0;
      let bMax = 0;
      for (let k = start; k < end; k++) {
        const v = series[k];
        bSum += v;
        if (v > bMax) bMax = v;
      }
      this.timeline.push({ phaseIndex: phase.index, avgMs: end > start ? bSum / (end - start) : 0, maxMs: bMax });
    }

    const result = Object.assign(base, {
      timing: useGpu ? 'gpu' : 'wall',
      avgFps: st.avgFps,
      avgMs: st.avgMs,
      medianMs: st.medianMs,
      p99Ms: st.p99Ms,
      maxMs: st.maxMs,
      low1Fps: st.low1Fps,
      low01Fps: st.low01Fps,
      low1TimeFps: st.low1TimeFps,
      low1First,
      low1Second,
      avgFpsFirst,
      avgFpsSecond,
      stutterPct: st.stutterPct,
      stutterFrames: st.stutterFrames,
      beyondPct: st.beyondPct,
      stalls,
      stallsPerMin,
      busyPct,
      gpuCoverage: this.frameCount > 0 ? this.gpuCount / this.frameCount : 0,
      score
    });
    this.phaseResults.push(result);
    return result;
  }

  /**
   * Final report:
   *  - speedScore  = base phase (game fits into VRAM): GPU + memory bus + power limit
   *  - modernScore = mean of ladder steps 4.5 and 5.5 GB (modern 1080p games)
   *  - kneeGB      = largest per-frame working set that is still smooth
   *  Phase score = (0.5 x Avg + 0.5 x 1% Low by time) x stutter/stall multiplier.
   */
  buildFinalReport({ laptopLabel, modeId, presetId, cpuWorkers, cpuWanted = 0, preflight, gpuTimer, framesPerRaf }) {
    const ok = (p) => Boolean(p && p.frames >= 5 && p.score > 0 && !p.abortedReason);
    const byId = Object.fromEntries(this.phaseResults.map((p) => [p.id, p]));
    const p1 = byId.p1_base;
    const p5 = byId.p5_repeat;
    const pd = byId.p1_dlss;
    const steps = this.phaseResults.filter((p) => p.kind === 'step').sort((a, b) => a.hotGB - b.hotGB);
    const wall = this.vramWallInfo;

    const speedScore = ok(p1) ? p1.score : 0;
    // Upscaling gain vs the SAME frames of native rendering (first half of the base window)
    const dlssFps = ok(pd) ? pd.avgFps : null;
    const dlssGainPct = dlssFps != null && ok(p1) && p1.avgFpsFirst > 0 ? (dlssFps / p1.avgFpsFirst - 1) * 100 : null;
    const modernSteps = MODERN_STEPS_GB.map((gb) => steps.find((s) => Math.abs(s.hotGB - gb) < 0.01));
    const modernScore = modernSteps.every(Boolean)
      ? modernSteps.reduce((acc, s) => acc + (ok(s) ? s.score : 0), 0) / modernSteps.length
      : 0;

    // Knee: last smooth step before the first degraded one (relative to the first step)
    let kneeGB = null;
    let kneeFail = null;
    const ref = steps.find(ok);
    if (ref && ref === steps[0]) {
      for (const s of steps) {
        s.relScore = s.score / ref.score;
        s.relLow = s.low1TimeFps / ref.low1TimeFps;
        const smooth = ok(s) && s.relScore >= KNEE_SCORE_RATIO && s.relLow >= KNEE_LOW_RATIO && s.stutterPct < KNEE_STUTTER_PCT;
        // Beyond the knee VRAM is over-committed even if a step looks smoother: the driver then
        // keeps part of the textures in system RAM (read over PCIe) and migrates less often.
        s.afterKnee = Boolean(kneeFail);
        s.smooth = smooth && !kneeFail;
        if (!kneeFail) {
          if (smooth) kneeGB = s.hotGB;
          else kneeFail = s;
        }
      }
    }
    const kneeAll = Boolean(steps.length && !kneeFail && kneeGB != null && !wall);
    // Stability from the MEDIAN frame time: heat / power limit slow every frame, while the
    // first seconds after the ladder also contain textures paging back into VRAM (spikes).
    const stabilityPct = ok(p1) && ok(p5) ? (p1.medianMs / p5.medianMs) * 100 : null;
    const scored = this.phaseResults.filter((p) => p.frames >= 5 && p.busyPct != null);
    const minBusyPct = scored.length ? Math.min(...scored.map((p) => p.busyPct)) : null;

    const diagnosis = [];
    const refreshHz = preflight?.refreshHz || 60;
    if (preflight && preflight.gpuClass !== 'dgpu') {
      diagnosis.push({ level: 'danger', text: `УВАГА: тест виконано не на дискретній NVIDIA/AMD GPU (${preflight.rendererStr}). Результат недійсний.` });
    }
    if (preflight?.powerInfo?.supported && preflight.powerInfo.charging === false) {
      diagnosis.push({ level: 'danger', text: 'Тест ішов від батареї — GPU обмежена до 20–35 Вт. Результат недійсний, підключіть рідний блок живлення.' });
    }
    if (!gpuTimer?.enabled) {
      diagnosis.push({ level: 'warn', text: 'Апаратний GPU-таймер недоступний: час кадру оцінено як (інтервал оновлення екрана / кадрів на оновлення). Точність нижча.' });
    } else if (this.phaseResults.some((p) => p.frames >= 5 && p.gpuCoverage < 0.5)) {
      diagnosis.push({ level: 'warn', text: 'GPU-таймер пропустив понад половину кадрів у якійсь фазі (часті зміни частот / драйвер). Точність 1% Low знижена.' });
    }
    if (minBusyPct != null && minBusyPct < 90) {
      const glHint = /OpenGL/i.test(preflight?.rendererStr || '')
        ? ' Бекенд OpenGL (Linux / нестандартний Chrome): браузер не накладає кадри, GPU простоює між оновленнями екрана. На Windows (D3D11) цього немає — порівнюйте ноутбуки лише на Windows.'
        : '';
      diagnosis.push({ level: 'warn', text: `GPU була завантажена лише на ${minBusyPct.toFixed(0)}% у якійсь фазі (обмежує CPU / драйвер / браузер). Для слабшої за потужністю карти результат може бути завищено.${glHint}` });
    } else if (minBusyPct != null) {
      diagnosis.push({ level: 'ok', text: `Рендер поза екраном: ${framesPerRaf} кадр(и) на оновлення ${refreshHz} Гц, GPU завантажена ≥ ${minBusyPct.toFixed(0)}% — VSync не обмежував, ліміт потужності задіяно повністю.` });
    }
    if (wall) {
      diagnosis.push({ level: 'danger', text: `Тест зупинено: відеопам'ять вичерпано (${wall.reason}) на ~${(wall.allocMB / 1024).toFixed(2)} ГБ. Попередні фази збережено.` });
    }
    if (kneeFail) {
      const lvl = kneeGB == null || kneeGB < 4.0 ? 'danger' : kneeGB < 5.0 ? 'warn' : 'ok';
      diagnosis.push({
        level: lvl,
        text: `Ефективна відеопам'ять для гри ≈ ${kneeGB == null ? '< ' + steps[0].hotGB.toFixed(1) : kneeGB.toFixed(1)} ГБ на кадр. ` +
          `На кроці ${kneeFail.hotGB.toFixed(1)} ГБ: FPS ${kneeFail.avgFps.toFixed(1)}, 1% Low ${kneeFail.low1TimeFps.toFixed(1)} ` +
          `(${((kneeFail.relLow || 0) * 100 - 100).toFixed(0)}%), фризи ${kneeFail.stutterPct.toFixed(1)}% часу. ` +
          'У реальних іграх понад цей обсяг: фризи або рушій сам знижує якість текстур (на FPS не видно).'
      });
    } else if (wall && kneeGB != null) {
      diagnosis.push({ level: kneeGB < 4.0 ? 'danger' : 'warn', text: `Ефективна відеопам'ять для гри ≈ ${kneeGB.toFixed(1)} ГБ на кадр: наступний крок зупинено через вичерпання пам'яті.` });
    } else if (kneeAll) {
      diagnosis.push({ level: 'ok', text: `Драбина VRAM пройдена плавно до ${kneeGB.toFixed(1)} ГБ на кадр — відеопам'яті вистачає для всіх кроків тесту.` });
    } else if (steps.length) {
      diagnosis.push({ level: 'warn', text: 'Драбину VRAM не вдалося оцінити (перший крок не виміряно або перервано).' });
    }
    // Temporary vs permanent: did the degraded steps recover in their second half?
    const degraded = steps.filter((s) => s.smooth === false && Number.isFinite(s.low1Second));
    if (degraded.length && ref) {
      const recovered = degraded.filter((s) => s.low1Second >= RECOVER_RATIO * ref.low1TimeFps);
      diagnosis.push(recovered.length === degraded.length
        ? { level: 'ok', text: `Просідання на кроках понад VRAM тимчасові: у другій половині кожного кроку 1% Low повертається (≥ ${Math.round(RECOVER_RATIO * 100)}% від норми) — це довантаження текстур після зміни набору.` }
        : { level: 'warn', text: `Просідання на кроках понад VRAM постійні: у другій половині кроків ${degraded.filter((s) => !recovered.includes(s)).map((s) => s.hotGB.toFixed(1)).join(', ')} ГБ 1% Low не відновлюється — поки гра підвантажує нові текстури, фризи йдуть весь час.` });
    }
    // Static level (no streaming) vs the same working set with streaming
    const stat = this.phaseResults.find((p) => p.kind === 'static');
    const twin = stat && steps.find((s) => Math.abs(s.hotGB - stat.hotGB) < 0.01);
    if (ok(stat) && ref) {
      const relLow = stat.low1TimeFps / ref.low1TimeFps;
      const relFps = stat.avgFps / ref.avgFps;
      const smoothStatic = relLow >= KNEE_LOW_RATIO && stat.stutterPct < KNEE_STUTTER_PCT;
      const twinTxt = ok(twin) ? ` (з підвантаженням: FPS ${twin.avgFps.toFixed(1)}, 1% Low ${twin.low1TimeFps.toFixed(1)})` : '';
      stat.smooth = smoothStatic;
      diagnosis.push({
        level: smoothStatic ? (relFps >= 0.93 ? 'ok' : 'warn') : 'danger',
        text: `Статичний рівень ${stat.hotGB.toFixed(1)} ГБ без підвантаження: FPS ${stat.avgFps.toFixed(1)} (${((relFps - 1) * 100).toFixed(0)}% від кроку ${ref.hotGB.toFixed(1)} ГБ), ` +
          `1% Low ${stat.low1TimeFps.toFixed(1)}${twinTxt}. ` +
          (smoothStatic
            ? (relFps >= 0.93
              ? 'Коли рівень завантажено й текстури не міняються — плавно: фризи дає лише довантаження (поворот камери, нова зона).'
              : 'Без фризів, але частина текстур читається через PCIe — FPS нижчий постійно.')
            : 'Фризи лишаються навіть без підвантаження — відеопам\'яті не вистачає на сам кадр.')
      });
    }
    if (dlssFps != null) {
      diagnosis.push({
        level: 'ok',
        text: `Як з DLSS Quality (рендер 1280×720 → апскейл 1080p): ${dlssFps.toFixed(1)} FPS, 1% Low ${pd.low1TimeFps.toFixed(1)}` +
          (dlssGainPct != null ? ` — на ${dlssGainPct.toFixed(0)}% швидше за нативний 1080p (${p1.avgFpsFirst.toFixed(1)} FPS на тих самих кадрах).` : '.') +
          ' У WebGL немає тензорних ядер, тому апскейл рахується шейдером, як FSR 2; справжній DLSS на RTX дає приріст того самого порядку. Текстури займають стільки ж відеопам\'яті, буфери рендеру — на ~60 МБ менше.'
      });
    }
    if (stabilityPct != null) {
      diagnosis.push(stabilityPct < 93
        ? { level: 'warn', text: `Наприкінці тесту швидкість ${stabilityPct.toFixed(1)}% від початкової — нагрів або ліміт потужності. Перевірте частоти/температуру в nvidia-smi / FurMark.` }
        : { level: 'ok', text: `Стабільність: наприкінці тесту ${stabilityPct.toFixed(1)}% від початкової швидкості (медіанний кадр, ті самі кадри).` });
      const lowRef = p1.low1TimeFps;
      if (Number.isFinite(p5.low1First) && p5.low1First < RECOVER_RATIO * lowRef) {
        diagnosis.push(p5.low1Second >= RECOVER_RATIO * lowRef
          ? { level: 'ok', text: `Просідання на початку повтору тимчасові (1% Low ${p5.low1First.toFixed(1)} → ${p5.low1Second.toFixed(1)}): після драбини Windows повертає текстури бази з оперативної пам'яті у VRAM. Це не нагрів — у грі так буває після важкої сцени.` }
          : { level: 'warn', text: `1% Low у повторі нижче бази весь час (${p5.low1First.toFixed(1)} / ${p5.low1Second.toFixed(1)} проти ${lowRef.toFixed(1)}) — нестабільні частоти (нагрів / ліміт потужності) або фонові процеси.` });
      }
    }
    // Steps beyond the knee that look smoother than the first failed step
    const looksBetter = steps.filter((s) => s.afterKnee && kneeFail && s.low1TimeFps > kneeFail.low1TimeFps * 1.2);
    if (looksBetter.length) {
      diagnosis.push({
        level: 'ok',
        text: `На кроках ${looksBetter.map((s) => s.hotGB.toFixed(1)).join(', ')} ГБ фризів менше, ніж на ${kneeFail.hotGB.toFixed(1)} ГБ, але медіанний кадр повільніший ` +
          `(${looksBetter[0].medianMs.toFixed(1)} проти ${kneeFail.medianMs.toFixed(1)} мс). Коли перевищення велике, драйвер перестає ганяти текстури туди-сюди й тримає частину в оперативній пам'яті (читання через PCIe): ` +
          'менше ривків, але постійно нижча швидкість. Відеопам\'яті від цього більше не стало.'
      });
    }
    const lastStep = steps.length ? steps[steps.length - 1] : null;
    for (const p of [p1, kneeFail || lastStep]) {
      const txt = p && formatPassBreakdown(p.passMs);
      if (txt) diagnosis.push({ level: 'ok', text: `Розподіл GPU-часу, ${p.shortName}: ${txt}` });
    }
    if (this.focusInterrupted) {
      diagnosis.push({ level: 'warn', text: 'Під час тесту вкладка втрачала фокус (Alt-Tab) — краще повторити без згортання.' });
    }
    if (this.phaseResults.some((p) => p.overflow)) {
      diagnosis.push({ level: 'warn', text: 'Буфер кадрів переповнився (дуже високий FPS) — для цієї GPU оберіть профіль Extreme.' });
    }
    if (cpuWorkers && cpuWanted > cpuWorkers) {
      diagnosis.push({ level: 'warn', text: `Імітацію CPU зменшено з ${cpuWanted} до ${cpuWorkers} потоків: вони відбирали час у потоків браузера, що подають кадри на GPU. Увімкніть у фірмовій утиліті (OMEN Gaming Hub / Armoury Crate тощо) пріоритет ігрової програми або закрийте фонові програми — і однаково на обох ноутбуках.` });
    }
    if (!cpuWorkers) {
      diagnosis.push({ level: 'warn', text: 'Імітацію навантаження CPU вимкнено — на ноутбуці з Dynamic Boost GPU отримала більше ват, ніж у реальній грі.' });
    }

    const report = {
      v: BENCH_VERSION,
      ts: new Date().toISOString(),
      label: (laptopLabel || '').trim() || shortGpuName(preflight?.rendererStr || 'Laptop'),
      gpu: preflight?.rendererStr || 'Unknown',
      backend: detectBackend(preflight?.rendererStr || ''),
      browser: preflight?.browser || '?',
      mode: modeId,
      preset: presetId,
      cpuWorkers: cpuWorkers || 0,
      cpuThreads: preflight?.cpuThreads || 0,
      refreshHz,
      charging: preflight?.powerInfo?.supported ? preflight.powerInfo.charging : null,
      framesPerRaf,
      minBusyPct: r1(minBusyPct),
      speedScore: r1(speedScore) ?? 0,
      dlssScore: ok(pd) ? r1(pd.score) : null,
      dlssFps: r1(dlssFps),
      dlssGainPct: r1(dlssGainPct),
      modernScore: r1(modernScore) ?? 0,
      kneeGB,
      kneeAll,
      stabilityPct: r1(stabilityPct),
      vramWall: wall,
      focusInterrupted: this.focusInterrupted,
      gpuTimer: {
        available: Boolean(gpuTimer?.enabled),
        discarded: gpuTimer?.discarded || 0,
        skipped: gpuTimer?.skipped || 0
      },
      phases: this.phaseResults,
      timeline: this.timeline.map((t) => [t.phaseIndex, r2(t.avgMs), r2(t.maxMs)]), // [phase, avg, max] ms
      diagnosis
    };
    report.compareCode = encodeCompareCode(report);
    return report;
  }
}

export function shortGpuName(raw) {
  const m = raw.match(/(?:RTX|GTX|RX)\s*\d{3,4}(?:\s*(?:Ti|Super|XT))?(?:\s*\d+\s*GB)?/i);
  return m ? m[0].replace(/\s+/g, ' ') : raw.slice(0, 24);
}

export function detectBackend(raw) {
  if (/Direct3D11|D3D11/i.test(raw)) return 'D3D11';
  if (/Direct3D9|D3D9/i.test(raw)) return 'D3D9';
  if (/Vulkan/i.test(raw)) return 'Vulkan';
  if (/OpenGL/i.test(raw)) return 'OpenGL';
  if (/Metal/i.test(raw)) return 'Metal';
  return '?';
}

/**
 * Compact URL-safe comparison code (`NB3:...`) to move a result to the other laptop.
 * Contains the version and all run conditions.
 */
export function encodeCompareCode(report) {
  const compact = {
    v: report.v,
    l: report.label.slice(0, 32),
    g: shortGpuName(report.gpu),
    b: report.backend,
    br: report.browser,
    m: report.mode === 'express' ? 'e' : 'f',
    pr: report.preset === 'extreme' ? 'x' : 'g',
    c: report.cpuWorkers,
    hz: report.refreshHz,
    ch: report.charging == null ? -1 : (report.charging ? 1 : 0),
    k: report.framesPerRaf,
    bu: report.minBusyPct,
    s: report.speedScore,
    dl: report.dlssScore,
    df: report.dlssFps,
    dg: report.dlssGainPct,
    mo: report.modernScore,
    kn: report.kneeGB,
    ka: report.kneeAll ? 1 : 0,
    st: report.stabilityPct,
    vw: report.vramWall ? r1(report.vramWall.allocMB / 1024) : 0,
    p: report.phases.map((p) => [p.id, p.hotGB, r1(p.avgFps), r1(p.low1TimeFps), r2(p.stutterPct), r1(p.score)])
  };
  const bytes = new TextEncoder().encode(JSON.stringify(compact));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return COMPARE_PREFIX + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCompareCode(rawStr) {
  const cleaned = (rawStr || '').trim();
  if (/^NB[12]:/.test(cleaned)) {
    throw new Error('Це код старої версії тесту (NB1/NB2). Пройдіть тест новою версією на обох ноутбуках.');
  }
  if (!cleaned.startsWith(COMPARE_PREFIX)) {
    throw new Error(`Код має починатися з "${COMPARE_PREFIX}"`);
  }
  let b64 = cleaned.slice(COMPARE_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  let data;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Код пошкоджено (скопійовано не повністю?)');
  }
  if (!data || !Array.isArray(data.p) || typeof data.v !== 'string') {
    throw new Error('Пошкоджений формат коду порівняння');
  }
  return data;
}
