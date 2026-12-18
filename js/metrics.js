/**
 * NovaBench 3D — Zero-Allocation Telemetry, Hardware GPU Timer & Comparison Codec
 *
 * Pre-allocates Float32Array buffers once so V8 GC pauses never pollute 0.1% Low.
 * Computes CapFrameX / Digital Foundry standard metrics:
 *   Avg FPS, 1% Low, 0.1% Low, P99 ms, Stutter Index, Spillover Penalty, Thermal Stability.
 */

import { MAX_PHASE_FRAMES, SETTLE_FRAMES, BENCH_VERSION } from './config.js';

/**
 * Asynchronous 5-slot ring buffer for EXT_disjoint_timer_query_webgl2.
 * Never stalls the GPU pipeline and discards readings whenever GPU_DISJOINT_EXT fires.
 */
export class GpuTimerRing {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.enabled = Boolean(this.ext);
    this.pending = [];
    this.activeQuery = null;
    this.lastGpuMs = NaN;
    // 16-sample rolling ring for smooth HUD GPU ms & GPU Load % (zero allocations)
    this._rollBuf = new Float32Array(16);
    this._rollHead = 0;
    this._rollCount = 0;
  }

  begin() {
    if (!this.enabled || this.activeQuery) return;
    // Prevent unbounded queue if driver stops resolving
    if (this.pending.length >= 6) return;
    const q = this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.activeQuery = q;
  }

  end() {
    if (!this.enabled || !this.activeQuery) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.activeQuery);
    this.activeQuery = null;
  }

  /**
   * Non-blocking poll for all finished GPU queries.
   * Calls `onSample(ms)` for each completed query so zero samples are dropped.
   */
  poll(onSample) {
    if (!this.enabled || this.pending.length === 0) return NaN;
    const gl = this.gl;
    const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT);

    if (disjoint) {
      while (this.pending.length > 0) {
        gl.deleteQuery(this.pending.shift());
      }
      return NaN;
    }

    let latestMs = NaN;
    while (this.pending.length > 0) {
      const q = this.pending[0];
      const available = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE);
      if (!available) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      gl.deleteQuery(this.pending.shift());
      if (ns > 0 && ns < 5e9) {
        latestMs = ns * 1e-6;
        this.lastGpuMs = latestMs;
        this._rollBuf[this._rollHead] = latestMs;
        this._rollHead = (this._rollHead + 1) & 15;
        if (this._rollCount < 16) this._rollCount++;
        if (onSample) onSample(latestMs);
      }
    }
    return latestMs;
  }

  getRollingGpuMs() {
    if (this._rollCount === 0) return NaN;
    let sum = 0;
    for (let i = 0; i < this._rollCount; i++) sum += this._rollBuf[i];
    return sum / this._rollCount;
  }

  reset() {
    if (!this.enabled) return;
    if (this.activeQuery) {
      try {
        this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      } catch {
        // Ignore if context lost
      }
      this.gl.deleteQuery(this.activeQuery);
      this.activeQuery = null;
    }
    while (this.pending.length > 0) {
      this.gl.deleteQuery(this.pending.shift());
    }
    this.lastGpuMs = NaN;
    this._rollHead = 0;
    this._rollCount = 0;
  }
}

export class MetricsRecorder {
  constructor() {
    // Pre-allocated buffers reused across runs (zero heap churn during hot loop)
    this.wallBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.gpuBuf = new Float32Array(MAX_PHASE_FRAMES);
    this.frameTimestamps = new Float32Array(MAX_PHASE_FRAMES);
    this.gpuTimestamps = new Float32Array(MAX_PHASE_FRAMES);
    this.sortScratch = new Float32Array(MAX_PHASE_FRAMES);

    // Live 240-sample sparkline ring buffer
    this.sparkSize = 240;
    this.sparkBuf = new Float32Array(this.sparkSize);
    this.sparkHead = 0;
    this.sparkCount = 0;

    // Downsampled timeline across whole run for final chart (max 600 points)
    this.timeline = [];
    this.phaseResults = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;

    this._resetPhaseBuffers();
  }

  resetRun() {
    this.phaseResults = [];
    this.timeline = [];
    this.focusInterrupted = false;
    this.vramWallInfo = null;
    this.sparkBuf.fill(0);
    this.sparkHead = 0;
    this.sparkCount = 0;
    this._resetPhaseBuffers();
  }

  _resetPhaseBuffers() {
    this.phaseCount = 0;
    this.gpuCount = 0;
    this.settleCounter = 0;
    this.phaseElapsedMs = 0;
  }

  beginPhase(phaseDef) {
    this.currentPhase = phaseDef;
    this._resetPhaseBuffers();
  }

  /**
   * Hot-path per-frame wall recorder (zero object allocations).
   */
  recordFrame(wallMs) {
    // Push to live sparkline even during warmup/settle so graph stays alive
    this.sparkBuf[this.sparkHead] = wallMs;
    this.sparkHead = (this.sparkHead + 1) % this.sparkSize;
    if (this.sparkCount < this.sparkSize) this.sparkCount++;

    if (!this.currentPhase || !this.currentPhase.scored) return;

    if (this.settleCounter < SETTLE_FRAMES) {
      this.settleCounter++;
      return;
    }

    if (this.phaseCount < MAX_PHASE_FRAMES) {
      const idx = this.phaseCount;
      this.wallBuf[idx] = wallMs;
      this.phaseElapsedMs += wallMs;
      this.frameTimestamps[idx] = this.phaseElapsedMs;
      this.phaseCount++;
    }
  }

  /**
   * Records every completed hardware GPU timer query (zero allocations).
   */
  recordGpuSample(gpuMs) {
    if (!this.currentPhase || !this.currentPhase.scored) return;
    if (this.settleCounter < SETTLE_FRAMES) return;
    if (!Number.isNaN(gpuMs) && gpuMs > 0 && this.gpuCount < MAX_PHASE_FRAMES) {
      this.gpuBuf[this.gpuCount] = gpuMs;
      this.gpuTimestamps[this.gpuCount] = this.phaseElapsedMs;
      this.gpuCount++;
    }
  }

  /**
   * Rolling live stats over the last ~60 frames for 4Hz HUD display.
   */
  getLiveSnapshot() {
    const n = Math.min(this.sparkCount, 60);
    if (n === 0) return { fps: 0, ms: 0, low1Fps: 0 };
    let sum = 0;
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const idx = (this.sparkHead - 1 - i + this.sparkSize) % this.sparkSize;
      const v = this.sparkBuf[idx];
      sum += v;
      if (v > worst) worst = v;
    }
    const avgMs = sum / n;
    return {
      fps: avgMs > 0 ? 1000 / avgMs : 0,
      ms: avgMs,
      low1Fps: worst > 0 ? 1000 / worst : 0
    };
  }

  /**
   * Finalizes current scored phase into exact percentile metrics.
   */
  finishPhase(vramMB, abortedReason = null) {
    const phase = this.currentPhase;
    if (!phase || !phase.scored) return null;

    const n = this.phaseCount;
    if (n < 5) {
      const empty = {
        id: phase.id,
        name: phase.name,
        shortName: phase.shortName,
        vramMB,
        frames: n,
        avgFps: 0,
        avgMs: 0,
        medianMs: 0,
        low1Fps: 0,
        low01Fps: 0,
        p99Ms: 0,
        stutterPct: 100,
        avgGpuMs: NaN,
        avgGpuFps: NaN,
        gpu1LowFps: NaN,
        gpu01LowFps: NaN,
        gpuP99Ms: NaN,
        thermalStabilityPct: null,
        gpuThermalStabilityPct: null,
        abortedReason
      };
      this.phaseResults.push(empty);
      return empty;
    }

    // Copy to scratch and sort ascending (ms)
    const slice = this.sortScratch.subarray(0, n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = this.wallBuf[i];
      slice[i] = v;
      sum += v;
    }
    slice.sort();

    const avgMs = sum / n;
    const avgFps = 1000 / avgMs;
    const medianMs = slice[Math.floor(n * 0.5)];
    const p99Ms = slice[Math.min(n - 1, Math.floor(n * 0.99))];

    // CapFrameX standard: 1% Low = average of worst 1% frames (highest frame times)
    const count1 = Math.max(1, Math.ceil(n * 0.01));
    let sum1 = 0;
    for (let i = n - count1; i < n; i++) sum1 += slice[i];
    const low1Fps = 1000 / (sum1 / count1);

    // 0.1% Low = average of worst 0.1% frames
    const count01 = Math.max(1, Math.ceil(n * 0.001));
    let sum01 = 0;
    for (let i = n - count01; i < n; i++) sum01 += slice[i];
    const low01Fps = 1000 / (sum01 / count01);

    // Hardware GPU timer metrics (100% immune to 60Hz vs 144Hz VSync quantization!)
    let avgGpuMs = NaN;
    let avgGpuFps = NaN;
    let gpu1LowFps = NaN;
    let gpu01LowFps = NaN;
    let gpuP99Ms = NaN;
    if (this.gpuCount >= 5) {
      const gn = this.gpuCount;
      const gSlice = this.sortScratch.subarray(0, gn);
      let gSum = 0;
      for (let i = 0; i < gn; i++) {
        const v = this.gpuBuf[i];
        gSlice[i] = v;
        gSum += v;
      }
      gSlice.sort();
      avgGpuMs = gSum / gn;
      avgGpuFps = avgGpuMs > 0 ? 1000 / avgGpuMs : NaN;
      gpuP99Ms = gSlice[Math.min(gn - 1, Math.floor(gn * 0.99))];

      const gc1 = Math.max(1, Math.ceil(gn * 0.01));
      let gs1 = 0;
      for (let i = gn - gc1; i < gn; i++) gs1 += gSlice[i];
      gpu1LowFps = 1000 / (gs1 / gc1);

      const gc01 = Math.max(1, Math.ceil(gn * 0.001));
      let gs01 = 0;
      for (let i = gn - gc01; i < gn; i++) gs01 += gSlice[i];
      gpu01LowFps = 1000 / (gs01 / gc01);
    }

    // Stutter Index (CapFrameX): % of frames exceeding max(33.33ms, 1.65x median)
    const spikeThreshold = Math.max(33.33, medianMs * 1.65);
    let stutterFrames = 0;
    for (let i = 0; i < n; i++) {
      if (this.wallBuf[i] > spikeThreshold) stutterFrames++;
    }
    const stutterPct = (stutterFrames / n) * 100;

    // Identical-Orbit Thermal Stability for Thermal Stress (Orbit 1 [0..33%] vs Orbit 3 [67..100%])
    // Because camera, point lights, and sway repeat identically across 3 orbits, non-throttling GPUs
    // score ~100.0% ± 0.5% and even a 5% thermal/TGP clock drop is immediately exposed.
    let thermalStabilityPct = null;
    let gpuThermalStabilityPct = null;
    if (phase.id === 'p4_thermal' && this.phaseElapsedMs > 12000) {
      const winMs = this.phaseElapsedMs / 3.0;
      const lastStart = this.phaseElapsedMs - winMs;

      let fSum = 0, fCnt = 0, lSum = 0, lCnt = 0;
      for (let i = 0; i < n; i++) {
        const ts = this.frameTimestamps[i];
        if (ts <= winMs) {
          fSum += this.wallBuf[i];
          fCnt++;
        } else if (ts >= lastStart) {
          lSum += this.wallBuf[i];
          lCnt++;
        }
      }
      if (fCnt >= 10 && lCnt >= 10) {
        const firstFps = 1000 / (fSum / fCnt);
        const lastFps = 1000 / (lSum / lCnt);
        thermalStabilityPct = Math.min(115, (lastFps / firstFps) * 100);
      }

      if (this.gpuCount >= 20) {
        let gfSum = 0, gfCnt = 0, glSum = 0, glCnt = 0;
        for (let i = 0; i < this.gpuCount; i++) {
          const ts = this.gpuTimestamps[i];
          if (ts <= winMs) {
            gfSum += this.gpuBuf[i];
            gfCnt++;
          } else if (ts >= lastStart) {
            glSum += this.gpuBuf[i];
            glCnt++;
          }
        }
        if (gfCnt >= 10 && glCnt >= 10) {
          const firstGpuFps = 1000 / (gfSum / gfCnt);
          const lastGpuFps = 1000 / (glSum / glCnt);
          gpuThermalStabilityPct = Math.min(115, (lastGpuFps / firstGpuFps) * 100);
        }
      }
    }

    // Downsample ~120 points per phase into final timeline chart (preserving max spike per bucket!)
    const buckets = Math.min(120, n);
    const step = n / buckets;
    for (let b = 0; b < buckets; b++) {
      const start = Math.floor(b * step);
      const end = Math.min(n, Math.floor((b + 1) * step));
      let bSum = 0;
      let bMax = 0;
      let bCnt = 0;
      for (let k = start; k < end; k++) {
        const v = this.wallBuf[k];
        bSum += v;
        if (v > bMax) bMax = v;
        bCnt++;
      }
      this.timeline.push({
        phaseIndex: phase.index,
        avgMs: bCnt > 0 ? bSum / bCnt : 0,
        maxMs: bMax
      });
    }

    const result = {
      id: phase.id,
      name: phase.name,
      shortName: phase.shortName,
      vramMB,
      frames: n,
      avgFps,
      avgMs,
      medianMs,
      low1Fps,
      low01Fps,
      p99Ms,
      stutterPct,
      avgGpuMs,
      avgGpuFps,
      gpu1LowFps,
      gpu01LowFps,
      gpuP99Ms,
      thermalStabilityPct,
      gpuThermalStabilityPct,
      abortedReason
    };
    this.phaseResults.push(result);
    return result;
  }

  /**
   * Computes final Esports & Modern AAA scores + Spillover (4.5GB & 6.8GB) & VSync diagnostics.
   * Uses hardware GPU timer (avgGpuFps / gpu1LowFps) when available so 60Hz and 144Hz laptops
   * are scored 100% fairly without VSync quantization bias!
   */
  buildFinalReport({ laptopLabel, modeId, presetId, preflight }) {
    const byId = Object.fromEntries(this.phaseResults.map((p) => [p.id, p]));
    const p1 = byId.p1_core;
    const p2 = byId.p2_medium;
    const p3 = byId.p3_high;
    const p4 = byId.p4_thermal;
    const p5 = byId.p5_ultra7g;

    const refreshHz = preflight?.refreshHz || 60;
    const frameBudgetMs = 1000 / refreshHz;
    let vsyncCappedPhases = 0;
    let vsyncQuantizedPhases = 0;

    for (const p of this.phaseResults) {
      const hasGpu = !Number.isNaN(p.avgGpuMs) && p.avgGpuMs > 0;
      const fullCap = p.avgFps >= refreshHz * 0.96 && hasGpu && p.avgGpuMs < frameBudgetMs * 0.85;
      // Half-rate VSync quantization (e.g. 20ms GPU time quantized to 33.3ms = 30 FPS on 60Hz screen)
      const halfCap = !fullCap && hasGpu && p.avgGpuMs < p.medianMs * 0.78 && Math.abs(p.medianMs - frameBudgetMs * 2) < 2.0;
      p.vsyncCapped = fullCap;
      p.vsyncQuantized = halfCap;
      if (fullCap) vsyncCappedPhases++;
      if (halfCap) vsyncQuantizedPhases++;
    }

    // Helper: pick VSync-immune GPU metric if available (no double stutter penalty!)
    const effAvg = (p) => {
      if (!p || p.frames < 5) return 0;
      return !Number.isNaN(p.avgGpuFps) ? p.avgGpuFps : p.avgFps;
    };
    const effLow1 = (p) => {
      if (!p || p.frames < 5) return 0;
      return !Number.isNaN(p.gpu1LowFps) ? p.gpu1LowFps : p.low1Fps;
    };

    // Spillover Penalty at 4.5 GB (Phase 4 vs Phase 1) — primary 4GB vs 6GB discriminator
    let spilloverPenaltyPct = 0;
    if (this.vramWallInfo && this.vramWallInfo.vramMB < 5000) {
      spilloverPenaltyPct = 100;
    } else if (p1 && p3 && effLow1(p1) > 0) {
      spilloverPenaltyPct = Math.max(0, Math.min(100, (1 - effLow1(p3) / effLow1(p1)) * 100));
    }

    // Extreme 6.8 GB (~7.8 GB total) Spillover Penalty (Phase 5 vs Phase 1)
    let spillover7gPct = null;
    if (this.vramWallInfo && this.vramWallInfo.vramMB >= 5000) {
      spillover7gPct = 100;
    } else if (p1 && p5 && effLow1(p1) > 0) {
      spillover7gPct = Math.max(0, Math.min(100, (1 - effLow1(p5) / effLow1(p1)) * 100));
    }

    // Use uncapped hardware GPU thermal stability whenever available (immune to 60Hz VSync!)
    let thermalStabilityPct = null;
    if (p4) {
      if (p4.gpuThermalStabilityPct != null && (p4.vsyncCapped || p4.vsyncQuantized)) {
        thermalStabilityPct = p4.gpuThermalStabilityPct;
      } else {
        thermalStabilityPct = p4.thermalStabilityPct;
      }
    }

    // Esports / Light Games Index (60% P1 + 40% P2 — raw clocks & 128-bit bus, VSync-fair)
    const p1Score = p1 ? (effAvg(p1) * 0.65 + effLow1(p1) * 0.35) : 0;
    const p2Score = p2 ? (effAvg(p2) * 0.55 + effLow1(p2) * 0.45) : p1Score * 0.8;
    const esportsIndex = Math.round((p1Score * 0.6 + p2Score * 0.4) * 100);

    // Modern AAA Playability Index (single fair pacing penalty — zero double-counting!):
    // 25% P2 (3.2GB) + 20% P3 (Thermal 2.9GB) + 35% P4 (4.5GB High) + 20% P5 (6.8GB Ultra)
    const scoreHeavy = (p) => {
      if (!p || p.frames < 5) return 0;
      const pacingMult = Math.max(0.65, 1 - p.stutterPct * 0.008);
      return (effAvg(p) * 0.35 + effLow1(p) * 0.65) * pacingMult;
    };
    const p3Score = (this.vramWallInfo && this.vramWallInfo.vramMB < 5000) ? 0 : scoreHeavy(p3);
    const p5Score = (this.vramWallInfo && this.vramWallInfo.vramMB >= 5000) ? 0 : scoreHeavy(p5);
    const thermalMult = thermalStabilityPct != null ? Math.min(1.0, Math.max(0.7, thermalStabilityPct / 95)) : 1.0;
    const p4Score = p4 ? (effAvg(p4) * 0.50 + effLow1(p4) * 0.50) * thermalMult : p2Score * 0.85;
    const aaaIndex = Math.round((p2Score * 0.25 + p4Score * 0.20 + p3Score * 0.35 + p5Score * 0.20) * 100);

    // Plain-Ukrainian automated hardware diagnosis
    const diagnosis = [];
    if (vsyncCappedPhases > 0) {
      diagnosis.push({
        level: 'warn',
        text: `Увага: ${vsyncCappedPhases} фаз(и) уперлися у VSync (${refreshHz} Гц). Індекси автоматично пораховано по апаратному GPU Timer (без впливу VSync); для ще вищого навантаження оберіть «Extreme AAA».`
      });
    } else if (vsyncQuantizedPhases > 0) {
      diagnosis.push({
        level: 'ok',
        text: `Екран ${refreshHz} Гц квантував Wall FPS до 30 FPS, але апаратний GPU Timer зафіксував точну швидкість чипа (~${p1 && !Number.isNaN(p1.avgGpuFps) ? p1.avgGpuFps.toFixed(1) : '?'} GPU FPS) — порівняння 60 Гц vs 144 Гц ноутбуків залишається 100% чесним!`
      });
    }

    if (this.vramWallInfo) {
      diagnosis.push({
        level: 'danger',
        text: `Критичне переповнення VRAM (${this.vramWallInfo.reason}) на позначці ~${(this.vramWallInfo.vramMB / 1024).toFixed(2)} ГБ! Попередні фази успішно збережено.`
      });
    } else if (spilloverPenaltyPct >= 35 || (p3 && p3.stutterPct >= 15)) {
      diagnosis.push({
        level: 'danger',
        text: `Сильний VRAM Spillover на 4.5 ГБ (Фаза 4): 1% Low просів на ${spilloverPenaltyPct.toFixed(0)}%, статери ${p3 ? p3.stutterPct.toFixed(1) : 0}%. Відповідає важким AAA без авто-зниження текстур (типова стіна 4 ГБ).`
      });
    } else if (spilloverPenaltyPct >= 18) {
      diagnosis.push({
        level: 'warn',
        text: `Помірна просадка на 4.5 ГБ (-${spilloverPenaltyPct.toFixed(0)}% по 1% Low) — пам'ять працює впритул до ліміту.`
      });
    } else {
      diagnosis.push({
        level: 'ok',
        text: `На 4.5 ГБ (Фаза 4) відмінна резидентність VRAM — 1% Low тримається рівно (втрата лише ${spilloverPenaltyPct.toFixed(0)}%).`
      });
    }

    if (spillover7gPct != null && !(this.vramWallInfo && this.vramWallInfo.vramMB < 5000)) {
      if (spillover7gPct >= 40 || (p5 && p5.stutterPct >= 15)) {
        diagnosis.push({
          level: 'warn',
          text: `Екстремальний тест 6.8 ГБ (~7.8 ГБ із ОС, Фаза 5): очікуване переповнення VRAM (-${spillover7gPct.toFixed(0)}% по 1% Low, статери ${p5 ? p5.stutterPct.toFixed(1) : 100}%). Порівняйте цифру Фази 5 між 4GB і 6GB — у 6GB деградація помітно м'якша.`
        });
      } else {
        diagnosis.push({
          level: 'ok',
          text: `Екстремальний тест 6.8 ГБ (Фаза 5) пройдено без сильного просідання (-${spillover7gPct.toFixed(0)}% по 1% Low) — карта має ≥ 8 ГБ VRAM або дуже швидкий PCIe-стрімінг!`
        });
      }
    }

    if (thermalStabilityPct != null) {
      if (thermalStabilityPct < 88) {
        diagnosis.push({
          level: 'warn',
          text: `Виявлено тепловий або TGP-тротлінг у Фазі 3 (чистий прогрів 2.9 ГБ): продуктивність впала до ${thermalStabilityPct.toFixed(1)}% від стартової. Перевірте систему охолодження!`
        });
      } else {
        diagnosis.push({
          level: 'ok',
          text: `Чиста стабільність охолодження та TGP (Фаза 3, 2.9 ГБ): ${thermalStabilityPct.toFixed(1)}% — система охолодження тримає частоти рівно.`
        });
      }
    }

    if (preflight && preflight.gpuClass !== 'dgpu') {
      diagnosis.push({
        level: 'danger',
        text: `УВАГА: тест виконано не на дискретній NVIDIA GPU (${preflight.rendererStr})! Результат не відображає потужність RTX 3050.`
      });
    }
    if (this.focusInterrupted) {
      diagnosis.push({
        level: 'warn',
        text: 'Під час тесту вкладка втрачала фокус (Alt-Tab) — для ідеальної точності краще прогнати без згортання вікна.'
      });
    }

    const report = {
      v: BENCH_VERSION,
      ts: new Date().toISOString(),
      label: (laptopLabel || '').trim() || shortGpuName(preflight?.rendererStr || 'Laptop'),
      gpu: preflight?.rendererStr || 'Unknown',
      mode: modeId,
      preset: presetId || 'ultra',
      refreshHz,
      vsyncCappedPhases,
      vsyncQuantizedPhases,
      charging: preflight?.powerInfo?.charging ?? null,
      esportsIndex,
      aaaIndex,
      spilloverPenaltyPct: Number(spilloverPenaltyPct.toFixed(1)),
      spillover7gPct: spillover7gPct != null ? Number(spillover7gPct.toFixed(1)) : null,
      thermalStabilityPct: thermalStabilityPct != null ? Number(thermalStabilityPct.toFixed(1)) : null,
      vramWall: this.vramWallInfo,
      focusInterrupted: this.focusInterrupted,
      phases: this.phaseResults,
      diagnosis
    };

    report.compareCode = encodeCompareCode(report);
    return report;
  }
}

function shortGpuName(raw) {
  const m = raw.match(/RTX\s*\d+\w*|GTX\s*\d+\w*|Radeon\s+RX\s*\d+\w*/i);
  return m ? m[0] : raw.slice(0, 24);
}

/**
 * Compact URL-safe comparison code (`NB1:...`) to transfer results between two laptops
 * on Nova Poshta (e.g. via Telegram Saved Messages / phone note / QR).
 */
export function encodeCompareCode(report) {
  const compact = {
    l: report.label.slice(0, 28),
    g: shortGpuName(report.gpu),
    m: report.mode === 'express' ? 'e' : 'f',
    pr: report.preset === 'extreme' ? 'x' : 'u',
    ei: report.esportsIndex,
    ai: report.aaaIndex,
    sp: report.spilloverPenaltyPct,
    s7: report.spillover7gPct,
    th: report.thermalStabilityPct,
    vw: report.vramWall ? Number((report.vramWall.vramMB / 1024).toFixed(2)) : 0,
    p: report.phases.map((p) => [
      p.id,
      Number(p.avgFps.toFixed(1)),
      Number(p.low1Fps.toFixed(1)),
      Number(p.low01Fps.toFixed(1)),
      Number(p.stutterPct.toFixed(1)),
      Number.isNaN(p.avgGpuFps) ? 0 : Number(p.avgGpuFps.toFixed(1)),
      Number.isNaN(p.gpu1LowFps) ? 0 : Number(p.gpu1LowFps.toFixed(1))
    ])
  };
  const json = JSON.stringify(compact);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'NB1:' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCompareCode(rawStr) {
  const cleaned = (rawStr || '').trim();
  if (!cleaned.startsWith('NB1:')) {
    throw new Error('Код має починатися з "NB1:"');
  }
  let b64 = cleaned.slice(4).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const json = new TextDecoder().decode(bytes);
  const data = JSON.parse(json);
  if (!data || !Array.isArray(data.p)) {
    throw new Error('Пошкоджений формат коду порівняння');
  }
  return data;
}
