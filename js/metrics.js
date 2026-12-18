/**
 * NovaBench 3D — Telemetry, Hardware GPU Timer, Scoring & Comparison Codec (v2)
 *
 * Measurement model (why two clocks):
 *  - Wall clock (rAF deltas) = what the player sees, includes driver/PCIe/CPU stalls,
 *    but every delta is a multiple of the display VSync interval (60 vs 144 Hz differ).
 *  - GPU timer (EXT_disjoint_timer_query_webgl2) = exact GPU work per frame, VSync-free,
 *    but blind to stalls outside the GPU command stream.
 *  => Avg / 1% Low come from the GPU timer, unless the wall clock is slower than the
 *     VSync-quantized GPU time can explain (then the frame rate is limited by something
 *     else and the wall clock is used). Stalls are counted from the wall clock as
 *     hitches (> max(60 ms, 3x median GPU frame)) — VSync alone can never produce them.
 *
 * Buffers are pre-allocated once so GC never pollutes the hot loop.
 */

import {
  MAX_PHASE_FRAMES,
  BENCH_VERSION,
  COMPARE_PREFIX,
  HITCH_MIN_MS,
  HITCH_MEDIAN_MULT
} from './config.js';

const MAX_PENDING_QUERIES = 12;

/**
 * Asynchronous ring of EXT_disjoint_timer_query_webgl2 queries. Never stalls the pipeline.
 * Each query carries the frame tag it belongs to, so samples of settle frames can be dropped.
 */
export class GpuTimerRing {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.enabled = Boolean(this.ext);
    this.pendingQ = [];
    this.pendingTag = [];
    this.activeQuery = null;
    this.activeTag = 0;
    this.discarded = 0; // samples thrown away because GPU_DISJOINT fired
    this.skipped = 0; // frames without a query (driver lagging > MAX_PENDING_QUERIES)
    this._rollBuf = new Float32Array(16);
    this._rollHead = 0;
    this._rollCount = 0;
  }

  begin(tag) {
    if (!this.enabled || this.activeQuery) return;
    if (this.pendingQ.length >= MAX_PENDING_QUERIES) {
      this.skipped++;
      return;
    }
    const q = this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.activeQuery = q;
    this.activeTag = tag;
  }

  end() {
    if (!this.enabled || !this.activeQuery) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pendingQ.push(this.activeQuery);
    this.pendingTag.push(this.activeTag);
    this.activeQuery = null;
  }

  /**
   * Non-blocking poll; calls onSample(ms, tag) for every finished query, in order.
   * Reads GPU_DISJOINT_EXT exactly once per call (reading resets it) and exposes it as
   * `lastDisjoint` so the PassProfiler can use the same flag.
   */
  poll(onSample) {
    this.lastDisjoint = false;
    if (!this.enabled) return;
    const gl = this.gl;
    if (gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
      this.lastDisjoint = true;
      this.discarded += this.pendingQ.length;
      this._dropPending();
      return;
    }
    if (this.pendingQ.length === 0) return;
    while (this.pendingQ.length > 0) {
      const q = this.pendingQ[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      gl.deleteQuery(q);
      this.pendingQ.shift();
      const tag = this.pendingTag.shift();
      if (ns > 0 && ns < 1e10) {
        const ms = ns * 1e-6;
        this._rollBuf[this._rollHead] = ms;
        this._rollHead = (this._rollHead + 1) & 15;
        if (this._rollCount < 16) this._rollCount++;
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
    for (const q of this.pendingQ) this.gl.deleteQuery(q);
    this.pendingQ.length = 0;
    this.pendingTag.length = 0;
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
      this.gl.deleteQuery(this.activeQuery);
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

export const PASS_NAMES = ['shadow', 'prepass', 'main', 'ssao', 'vol', 'ssr', 'taa', 'bloom', 'post'];
const PASS_LABELS = ['тіні', 'pre-pass', 'основний', 'SSAO', "об'єм. світло", 'SSR', 'TAA', 'bloom', 'тонмап+FXAA'];
const MAX_PENDING_PROFILES = 3;

/**
 * Per-pass GPU timing on every Nth frame (sequential TIME_ELAPSED queries — they cannot
 * overlap the whole-frame query, so a profiled frame replaces it; the pass sum is fed back
 * as that frame's GPU sample). Answers "what does this load actually stress?".
 */
export class PassProfiler {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.enabled = Boolean(this.ext);
    this.pending = [];
    this.cur = null;
    this.curTag = 0;
    this.curPass = -1;
    this.sums = new Float64Array(PASS_NAMES.length);
    this.tmp = new Float64Array(PASS_NAMES.length);
    this.count = 0;
  }

  get canBegin() {
    return this.enabled && !this.cur && this.pending.length < MAX_PENDING_PROFILES;
  }

  beginFrame(tag) {
    this.cur = new Array(PASS_NAMES.length).fill(null);
    this.curTag = tag;
    this.curPass = -1;
  }

  /** Called by the pipeline at the start of each pass. No-op when not profiling. */
  mark(passIdx) {
    if (!this.cur) return;
    const gl = this.gl;
    if (this.curPass >= 0) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.curPass = -1;
    const q = gl.createQuery();
    if (!q) return;
    this.cur[passIdx] = q;
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.curPass = passIdx;
  }

  endFrame() {
    if (!this.cur) return;
    if (this.curPass >= 0) this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push({ qs: this.cur, tag: this.curTag });
    this.cur = null;
    this.curPass = -1;
  }

  poll(disjoint, onTotal) {
    if (!this.enabled || this.pending.length === 0) return;
    const gl = this.gl;
    if (disjoint) {
      this._dropPending();
      return;
    }
    while (this.pending.length > 0) {
      const p = this.pending[0];
      let ready = true;
      for (const q of p.qs) {
        if (q && !gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
          ready = false;
          break;
        }
      }
      if (!ready) break;
      let total = 0;
      for (let i = 0; i < p.qs.length; i++) {
        const q = p.qs[i];
        let ms = 0;
        if (q) {
          ms = gl.getQueryParameter(q, gl.QUERY_RESULT) * 1e-6;
          gl.deleteQuery(q);
        }
        this.tmp[i] = ms;
        total += ms;
      }
      this.pending.shift();
      if (total > 0 && total < 10000) {
        for (let i = 0; i < this.tmp.length; i++) this.sums[i] += this.tmp[i];
        this.count++;
        if (onTotal) onTotal(total, p.tag);
      }
    }
  }

  /** Average ms per pass since the last call (null if no profiled frames), then resets. */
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
    for (const p of this.pending) for (const q of p.qs) if (q) this.gl.deleteQuery(q);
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
      for (const q of this.cur) if (q) this.gl.deleteQuery(q);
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

/** Sorted-copy statistics of the first `n` values of `buf` (ms). Uses `scratch` (no alloc). */
function frameStats(buf, n, scratch) {
  const s = scratch.subarray(0, n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    s[i] = buf[i];
    sum += buf[i];
  }
  s.sort();
  const worstAvgFps = (frac) => {
    const c = Math.max(1, Math.ceil(n * frac));
    let acc = 0;
    for (let i = n - c; i < n; i++) acc += s[i];
    return 1000 / (acc / c);
  };
  const avgMs = sum / n;
  return {
    avgMs,
    avgFps: 1000 / avgMs,
    medianMs: s[Math.floor(n * 0.5)],
    p99Ms: s[Math.min(n - 1, Math.floor(n * 0.99))],
    maxMs: s[n - 1],
    low1Fps: worstAvgFps(0.01), // CapFrameX definition: average of the worst 1% frames
    low01Fps: worstAvgFps(0.001)
  };
}

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);

export class MetricsRecorder {
  constructor() {
    this.wallBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.gpuBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.sortScratch = new Float32Array(MAX_PHASE_FRAMES);

    this.sparkSize = 240;
    this.sparkBuf = new Float32Array(this.sparkSize);
    this.sparkHead = 0;
    this.sparkCount = 0;

    this.timeline = [];
    this.phaseResults = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;
    this.frameBudgetMs = 1000 / 60;
    this.serial = 0;
    this.currentPhase = null;
    this._resetPhaseBuffers();
  }

  resetRun(refreshHz) {
    this.phaseResults = [];
    this.timeline = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;
    this.frameBudgetMs = 1000 / (refreshHz || 60);
    this.sparkBuf.fill(0);
    this.sparkHead = 0;
    this.sparkCount = 0;
    this.currentPhase = null;
    this._resetPhaseBuffers();
  }

  _resetPhaseBuffers() {
    this.phaseCount = 0;
    this.gpuCount = 0;
    this.settleMs = 0;
    this.settleElapsedMs = 0;
    this.settled = false;
    this.firstScoredSerial = Infinity;
    this.phaseElapsedMs = 0;
    this.overflow = false;
  }

  beginPhase(phaseDef) {
    this.currentPhase = phaseDef;
    this._resetPhaseBuffers();
    this.settleMs = Math.max(0, phaseDef.settleSec ?? 2) * 1000;
  }

  /** Tag of the frame that is about to be rendered (pass to GpuTimerRing.begin). */
  get frameTag() {
    return this.serial;
  }

  /** True once the current scored phase has passed its settle time. */
  get isSettled() {
    return Boolean(this.currentPhase && this.currentPhase.scored && this.settled);
  }

  /** Hot path: one call per rendered frame with the wall delta (ms). Zero allocations. */
  recordFrame(wallMs) {
    this.sparkBuf[this.sparkHead] = wallMs;
    this.sparkHead = (this.sparkHead + 1) % this.sparkSize;
    if (this.sparkCount < this.sparkSize) this.sparkCount++;

    const serial = this.serial++;
    const phase = this.currentPhase;
    if (!phase || !phase.scored) return;

    // Time-based settle: discard the first `settleSec` after every phase transition
    if (!this.settled) {
      this.settleElapsedMs += wallMs;
      if (this.settleElapsedMs >= this.settleMs) {
        this.settled = true;
        this.firstScoredSerial = serial + 1;
      }
      return;
    }

    if (this.phaseCount < MAX_PHASE_FRAMES) {
      this.wallBuf[this.phaseCount++] = wallMs;
      this.phaseElapsedMs += wallMs;
    } else {
      this.overflow = true;
    }
  }

  recordGpuSample(gpuMs, tag) {
    const phase = this.currentPhase;
    if (!phase || !phase.scored || !this.settled || tag < this.firstScoredSerial) return;
    if (gpuMs > 0 && this.gpuCount < MAX_PHASE_FRAMES) {
      this.gpuBuf[this.gpuCount++] = gpuMs;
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
  finishPhase(vramMB, { hotVramMB = vramMB, abortedReason = null, passMs = null } = {}) {
    const phase = this.currentPhase;
    this.currentPhase = null;
    if (!phase || !phase.scored) return null;

    const n = this.phaseCount;
    const base = {
      id: phase.id,
      index: phase.index,
      name: phase.name,
      shortName: phase.shortName,
      vramMB,
      hotVramMB,
      frames: n,
      gpuFrames: this.gpuCount,
      durationMs: this.phaseElapsedMs,
      overflow: this.overflow,
      abortedReason,
      passMs
    };

    if (n < 5) {
      const empty = Object.assign(base, {
        avgFps: 0, avgMs: 0, medianMs: 0, p99Ms: 0, maxMs: 0, low1Fps: 0, low01Fps: 0,
        avgGpuMs: NaN, avgGpuFps: NaN, gpuMedianMs: NaN, gpu1LowFps: NaN, gpu01LowFps: NaN,
        gpuP99Ms: NaN, quantWallMs: NaN, gpuCoverage: 0, hitches: 0, hitchesPerMin: 0
      });
      this.phaseResults.push(empty);
      return empty;
    }

    const w = frameStats(this.wallBuf, n, this.sortScratch);

    let g = null;
    let quantWallMs = NaN;
    const gn = this.gpuCount;
    if (gn >= 5) {
      g = frameStats(this.gpuBuf, gn, this.sortScratch);
      // Mean wall time a pure-GPU-bound frame would get under strict VSync (upper bound)
      const T = this.frameBudgetMs;
      let q = 0;
      for (let i = 0; i < gn; i++) q += Math.max(1, Math.ceil(this.gpuBuf[i] / T - 0.03)) * T;
      quantWallMs = q / gn;
    }

    const hitchThreshold = Math.max(HITCH_MIN_MS, HITCH_MEDIAN_MULT * (g ? g.medianMs : w.medianMs));
    let hitches = 0;
    for (let i = 0; i < n; i++) if (this.wallBuf[i] > hitchThreshold) hitches++;
    const minutes = Math.max(this.phaseElapsedMs / 60000, 1e-6);

    // ~120 timeline points per phase (avg + max spike per bucket)
    const buckets = Math.min(120, n);
    const step = n / buckets;
    for (let b = 0; b < buckets; b++) {
      const start = Math.floor(b * step);
      const end = Math.min(n, Math.floor((b + 1) * step));
      let bSum = 0;
      let bMax = 0;
      for (let k = start; k < end; k++) {
        const v = this.wallBuf[k];
        bSum += v;
        if (v > bMax) bMax = v;
      }
      this.timeline.push({ phaseIndex: phase.index, avgMs: end > start ? bSum / (end - start) : 0, maxMs: bMax });
    }

    const result = Object.assign(base, {
      avgFps: w.avgFps,
      avgMs: w.avgMs,
      medianMs: w.medianMs,
      p99Ms: w.p99Ms,
      maxMs: w.maxMs,
      low1Fps: w.low1Fps,
      low01Fps: w.low01Fps,
      avgGpuMs: g ? g.avgMs : NaN,
      avgGpuFps: g ? g.avgFps : NaN,
      gpuMedianMs: g ? g.medianMs : NaN,
      gpu1LowFps: g ? g.low1Fps : NaN,
      gpu01LowFps: g ? g.low01Fps : NaN,
      gpuP99Ms: g ? g.p99Ms : NaN,
      quantWallMs,
      gpuCoverage: gn / n,
      hitchThresholdMs: hitchThreshold,
      hitches,
      hitchesPerMin: hitches / minutes
    });
    this.phaseResults.push(result);
    return result;
  }

  /**
   * Final report: per-phase effective numbers, two headline scores and diagnosis.
   *  - fitScore   = games that fit into 4 GB (P1 60% + P2 40%)
   *  - heavyScore = modern game with ~5 GB of textures (P3)
   *  Phase score = (0.5 x Avg + 0.5 x 1% Low) x hitch multiplier (FPS-equivalent units).
   */
  buildFinalReport({ laptopLabel, modeId, presetId, cpuWorkers, preflight, gpuTimer }) {
    const refreshHz = preflight?.refreshHz || 60;
    let vsyncCappedPhases = 0;
    let nonGpuLimitedPhases = 0;

    for (const p of this.phaseResults) {
      const hasGpu = Number.isFinite(p.avgGpuMs) && p.gpuFrames >= 20 && p.gpuCoverage >= 0.3;
      p.vsyncCapped = hasGpu && p.avgFps >= refreshHz * 0.95 && p.avgGpuMs < (1000 / refreshHz) * 0.9;
      // Wall clock slower than VSync quantization of the GPU time can explain -> not GPU-bound
      p.nonGpuLimited = hasGpu && !p.vsyncCapped && p.avgMs > p.quantWallMs * 1.06 + 1.0;
      if (!hasGpu) {
        p.effAvgFps = p.avgFps;
        p.effLow1Fps = p.low1Fps;
      } else if (p.nonGpuLimited) {
        p.effAvgFps = Math.min(p.avgFps, p.avgGpuFps);
        p.effLow1Fps = Math.min(p.low1Fps, p.gpu1LowFps);
      } else {
        p.effAvgFps = p.avgGpuFps;
        p.effLow1Fps = p.gpu1LowFps;
      }
      p.timing = !hasGpu ? 'wall' : (p.nonGpuLimited ? 'wall+gpu' : 'gpu');
      const hitchMult = Math.min(1, Math.max(0.5, 1 - p.hitchesPerMin / 60));
      p.score = p.frames >= 5 ? (0.5 * p.effAvgFps + 0.5 * p.effLow1Fps) * hitchMult : 0;
      if (p.vsyncCapped) vsyncCappedPhases++;
      if (p.nonGpuLimited) nonGpuLimitedPhases++;
    }

    const byId = Object.fromEntries(this.phaseResults.map((p) => [p.id, p]));
    const p1 = byId.p1_base;
    const p2 = byId.p2_edge;
    const p3 = byId.p3_game5;
    const p4 = byId.p4_game7;
    const p5 = byId.p5_repeat;
    const wall = this.vramWallInfo;
    const ok = (p) => Boolean(p && p.frames >= 5 && !p.abortedReason);

    const fitScore = ok(p1) ? (ok(p2) ? p1.score * 0.6 + p2.score * 0.4 : p1.score) : 0;
    const heavyScore = ok(p3) ? p3.score : 0;
    const extremeScore = modeId === 'full' ? (ok(p4) ? p4.score : 0) : null;

    let spillPct = null;
    if (ok(p1) && p1.effLow1Fps > 0) {
      spillPct = ok(p3) ? Math.max(0, Math.min(100, (1 - p3.effLow1Fps / p1.effLow1Fps) * 100)) : (wall ? 100 : null);
    }
    const stabilityPct = ok(p1) && ok(p5) && p1.effAvgFps > 0 ? (p5.effAvgFps / p1.effAvgFps) * 100 : null;

    const diagnosis = [];
    if (preflight && preflight.gpuClass !== 'dgpu') {
      diagnosis.push({ level: 'danger', text: `УВАГА: тест виконано не на дискретній NVIDIA/AMD GPU (${preflight.rendererStr}). Результат недійсний.` });
    }
    if (preflight?.powerInfo?.supported && preflight.powerInfo.charging === false) {
      diagnosis.push({ level: 'danger', text: 'Тест ішов від батареї — GPU обмежена до 20–35 Вт. Результат недійсний, підключіть рідний блок живлення.' });
    }
    if (!gpuTimer?.enabled) {
      diagnosis.push({ level: 'warn', text: 'Апаратний GPU-таймер недоступний: усі цифри за wall-clock (залежать від частоти екрана). Порівнюйте лише з ноутбуком з такою самою частотою екрана.' });
    } else if (this.phaseResults.some((p) => p.frames >= 5 && p.gpuCoverage < 0.5)) {
      diagnosis.push({ level: 'warn', text: 'GPU-таймер пропустив понад половину кадрів у якійсь фазі (часті зміни частот / драйвер). Точність 1% Low знижена.' });
    }
    if (vsyncCappedPhases > 0) {
      diagnosis.push({ level: 'ok', text: `${vsyncCappedPhases} фаз(и) уперлися у VSync ${refreshHz} Гц — для них використано GPU-таймер (порівняння 60 і 144 Гц коректне).` });
    }
    if (nonGpuLimitedPhases > 0) {
      diagnosis.push({ level: 'warn', text: `У ${nonGpuLimitedPhases} фаз(ах) кадри повільніші, ніж робота GPU: обмежує процесор / драйвер / PCIe. Для цих фаз використано реальний (wall) FPS.` });
    }

    if (wall) {
      diagnosis.push({ level: 'danger', text: `Тест зупинено: відеопам'ять вичерпано (${wall.reason}) на ~${(wall.vramMB / 1024).toFixed(2)} ГБ. Попередні фази збережено; оцінка «гра ~5 ГБ» = 0, якщо фазу 3 не пройдено.` });
    }
    if (ok(p3)) {
      const drop = spillPct ?? 0;
      if (drop >= 35 || p3.hitchesPerMin >= 10) {
        diagnosis.push({ level: 'danger', text: `Гра ~5 ГБ (фаза 3): 1% Low нижче бази на ${drop.toFixed(0)}%, фризів ${p3.hitchesPerMin.toFixed(1)}/хв — нестача відеопам'яті (типово для 4 ГБ). У реальних іграх: фризи або примусово низькі текстури.` });
      } else if (drop >= 15 || p3.hitchesPerMin >= 3) {
        diagnosis.push({ level: 'warn', text: `Гра ~5 ГБ (фаза 3): помірна просадка (1% Low −${drop.toFixed(0)}%, фризів ${p3.hitchesPerMin.toFixed(1)}/хв) — пам'ять працює впритул.` });
      } else {
        diagnosis.push({ level: 'ok', text: `Гра ~5 ГБ (фаза 3): відеопам'яті вистачає (1% Low −${drop.toFixed(0)}%, фризів ${p3.hitchesPerMin.toFixed(1)}/хв).` });
      }
    }
    if (ok(p4)) {
      diagnosis.push({ level: 'warn', text: `Гра ~6.5 ГБ (фаза 4, клас 8 ГБ): ${p4.effAvgFps.toFixed(1)} FPS, 1% Low ${p4.effLow1Fps.toFixed(1)}, фризів ${p4.hitchesPerMin.toFixed(1)}/хв. Це перевантажує обидві карти — дивіться, у кого деградація м'якша.` });
    }
    if (stabilityPct != null) {
      if (stabilityPct < 93) {
        diagnosis.push({ level: 'warn', text: `Наприкінці тесту швидкість ${stabilityPct.toFixed(1)}% від початкової — нагрів або ліміт потужності. Перевірте частоти/температуру у FurMark/OCCT.` });
      } else {
        diagnosis.push({ level: 'ok', text: `Стабільність: наприкінці тесту ${stabilityPct.toFixed(1)}% від початкової швидкості.` });
      }
    }
    for (const p of [p1, p3]) {
      const txt = p && formatPassBreakdown(p.passMs);
      if (txt) diagnosis.push({ level: 'ok', text: `Розподіл GPU-часу, ${p.shortName}: ${txt}` });
    }
    if (this.focusInterrupted) {
      diagnosis.push({ level: 'warn', text: 'Під час тесту вкладка втрачала фокус (Alt-Tab) — краще повторити без згортання.' });
    }
    if (this.phaseResults.some((p) => p.overflow)) {
      diagnosis.push({ level: 'warn', text: 'Буфер кадрів переповнився (дуже високий FPS) — для цієї GPU оберіть профіль Extreme.' });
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
      mode: modeId,
      preset: presetId || 'ultra',
      cpuWorkers: cpuWorkers || 0,
      cpuThreads: preflight?.cpuThreads || 0,
      refreshHz,
      charging: preflight?.powerInfo?.charging ?? null,
      fitScore: r1(fitScore),
      heavyScore: r1(heavyScore),
      extremeScore: extremeScore == null ? null : r1(extremeScore),
      spillPct: spillPct == null ? null : r1(spillPct),
      stabilityPct: stabilityPct == null ? null : r1(stabilityPct),
      vsyncCappedPhases,
      nonGpuLimitedPhases,
      vramWall: wall,
      focusInterrupted: this.focusInterrupted,
      gpuTimer: {
        available: Boolean(gpuTimer?.enabled),
        discarded: gpuTimer?.discarded || 0,
        skipped: gpuTimer?.skipped || 0
      },
      phases: this.phaseResults,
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
 * Compact URL-safe comparison code (`NB2:...`) to move a result to the other laptop
 * (Telegram / phone note). Contains the version and all run conditions.
 */
export function encodeCompareCode(report) {
  const compact = {
    v: report.v,
    l: report.label.slice(0, 32),
    g: shortGpuName(report.gpu),
    b: report.backend,
    m: report.mode === 'express' ? 'e' : 'f',
    pr: report.preset === 'extreme' ? 'x' : 'u',
    c: report.cpuWorkers,
    hz: report.refreshHz,
    f: report.fitScore,
    h: report.heavyScore,
    x: report.extremeScore,
    sp: report.spillPct,
    st: report.stabilityPct,
    vw: report.vramWall ? r1(report.vramWall.vramMB / 1024) : 0,
    p: report.phases.map((p) => [
      p.id,
      r1(p.effAvgFps),
      r1(p.effLow1Fps),
      r1(p.hitchesPerMin),
      r1(p.avgGpuFps),
      r1(p.avgFps)
    ])
  };
  const bytes = new TextEncoder().encode(JSON.stringify(compact));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return COMPARE_PREFIX + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCompareCode(rawStr) {
  const cleaned = (rawStr || '').trim();
  if (cleaned.startsWith('NB1:')) {
    throw new Error('Це код старої версії тесту (NB1). Пройдіть тест новою версією на обох ноутбуках.');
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
