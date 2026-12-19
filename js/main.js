/**
 * NovaBench 3D — Application State Machine & Benchmark Runner (v3)
 *
 * PREFLIGHT -> warm-up (+ frames-per-refresh calibration) -> base -> VRAM ladder steps
 *           -> repeat of base -> REPORT
 * Each display refresh renders K offscreen frames (each GPU-timed), then copies the last one
 * to the canvas: the GPU always has queued work, so VSync never idles a power-limited card.
 * Handles visibilitychange & webglcontextlost safely.
 */

import * as THREE from 'three';
import {
  RENDER_WIDTH,
  RENDER_HEIGHT,
  RUN_MODES,
  LOAD_PRESETS,
  DEFAULT_PRESET,
  CPU_LOAD_WORKERS,
  CPU_LOAD_BUSY_MS,
  PROFILE_EVERY,
  MAX_FRAMES_PER_RAF,
  TARGET_GPU_BUSY,
  COLD_RESERVE_UNITS,
  STREAM_MB_PER_SEC,
  UNIT_MB,
  MATERIAL_SLOTS,
  unitsForWorkingSetGB,
  workingSetMB
} from './config.js?v=3.3.1';
import { runPreflight } from './preflight.js?v=3.3.1';
import { VramPoolManager, TextureStreamer } from './vram-pool.js?v=3.3.1';
import { BenchmarkScene } from './scene-builder.js?v=3.3.1';
import { RenderPipeline } from './render-pipeline.js?v=3.3.1';
import { GpuTimerRing, MetricsRecorder, PassProfiler } from './metrics.js?v=3.3.1';
import { BenchUI } from './ui.js?v=3.3.1';

const STREAM_INTERVAL_SEC = UNIT_MB / STREAM_MB_PER_SEC; // one 42.7 MB unit every ~0.33 s
const CALIBRATE_FIRST_SEC = 2.5; // warm-up: first K estimate from the rolling GPU time
const CALIBRATE_WINDOW_SEC = 1.25; // warm-up: then raise K while the GPU is < 95% busy

/** Game-like CPU load: N busy worker threads (see cpu-load.worker.js). */
class CpuLoad {
  constructor() {
    this.workers = [];
  }

  start(count) {
    this.stop();
    for (let i = 0; i < count; i++) {
      try {
        const w = new Worker(new URL('./cpu-load.worker.js?v=3.3.1', import.meta.url));
        w.postMessage({ cmd: 'start', busyMs: CPU_LOAD_BUSY_MS });
        this.workers.push(w);
      } catch {
        break; // workers blocked (e.g. file://) -> run without CPU load, report says so
      }
    }
    return this.workers.length;
  }

  /** Stops workers above `count`; returns the remaining number. */
  reduceTo(count) {
    while (this.workers.length > Math.max(0, count)) {
      const w = this.workers.pop();
      w.postMessage({ cmd: 'stop' });
      w.terminate();
    }
    return this.workers.length;
  }

  stop() {
    for (const w of this.workers) {
      w.postMessage({ cmd: 'stop' });
      w.terminate();
    }
    this.workers.length = 0;
  }
}

class NovaBenchApp {
  constructor() {
    this.canvas = document.getElementById('bench-canvas');
    this.ui = new BenchUI();
    this.state = 'INIT'; // INIT | PREFLIGHT | RUNNING | REPORT
    this.preflight = null;
    this.runToken = 0;

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: false, // FXAA + TAA instead
      powerPreference: 'high-performance',
      alpha: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false
    });
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(RENDER_WIDTH, RENDER_HEIGHT, false);
    this.renderer.setClearColor(0x000000, 0); // cleared G-buffer = zero velocity / no foliage flag

    this.gl = this.renderer.getContext();
    this.gpuTimer = new GpuTimerRing(this.gl);
    this.profiler = new PassProfiler(this.gl);
    this.frameNo = 0;
    this.metrics = new MetricsRecorder();
    this.vramPool = new VramPoolManager(this.renderer);
    this.streamer = new TextureStreamer(MATERIAL_SLOTS);
    this.benchScene = new BenchmarkScene();
    this.pipeline = new RenderPipeline(this.renderer, this.benchScene);
    this.cpuLoad = new CpuLoad();
    this._onGpuSample = (ms, tag) => {
      this.metrics.recordGpuSample(ms, tag);
      if (this.activeRun) this.activeRun.calGpuMs += ms;
    };

    this.isHidden = document.hidden;
    this.contextLost = false;
    this.activeRun = null;

    this._bindEvents();
    this._boot();
  }

  _bindEvents() {
    this.canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      this.contextLost = true;
      this._handleVramWall('webglcontextlost');
    });

    document.addEventListener('visibilitychange', () => {
      this.isHidden = document.hidden;
      if (this.state === 'RUNNING') {
        if (this.isHidden) {
          this.metrics.focusInterrupted = true;
        } else if (this.activeRun) {
          this.activeRun.lastFrameTs = performance.now(); // drop the Alt-Tab gap
        }
      }
    });

    this.ui.el.btnFullscreen.addEventListener('click', () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });

    this.ui.el.btnStart.addEventListener('click', () => {
      if (this.state === 'PREFLIGHT') this.startBenchmark();
    });
    this.ui.el.btnAbort.addEventListener('click', () => this.abortBenchmark());
    this.ui.el.btnRerun.addEventListener('click', () => this.resetToPreflight());
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.state === 'RUNNING') this.abortBenchmark();
    });
    window.addEventListener('pagehide', () => this.cpuLoad.stop());
  }

  async _boot() {
    this.preflight = await runPreflight(this.renderer);
    this.ui.renderPreflight(this.preflight);
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }

  _releaseUnits() {
    this.benchScene.clearSlots();
    this.vramPool.disposeAll();
    if (!this.contextLost) this.pipeline.setRenderMode('native');
  }

  async startBenchmark() {
    if (this.contextLost) {
      window.location.reload();
      return;
    }

    const modeId = this.ui.getSelectedMode();
    const mode = RUN_MODES[modeId] || RUN_MODES.full;
    const preset = LOAD_PRESETS[this.ui.getSelectedPreset()] || LOAD_PRESETS[DEFAULT_PRESET];
    const myToken = ++this.runToken;

    this.benchScene.setLoadPreset(preset);
    this.pipeline.setLoadPreset(preset);

    this.state = 'RUNNING';
    this.ui.showScreen('running');
    this.metrics.resetRun(this.gpuTimer.enabled);
    this.gpuTimer.reset();
    this.gpuTimer.resetCounters();
    this.profiler.reset();
    this._releaseUnits();

    const threads = navigator.hardwareConcurrency || 4;
    const cpuCount = this.ui.getCpuLoadEnabled() ? Math.min(CPU_LOAD_WORKERS, Math.max(1, threads - 2)) : 0;
    const refreshHz = this.preflight?.refreshHz || 60;

    this.activeRun = {
      token: myToken,
      modeId,
      presetId: preset.id,
      mode,
      refreshHz,
      phaseIdx: 0,
      phaseTime: 0,
      settled: false,
      completedPriorSec: 0,
      totalRunSec: mode.phases.reduce((acc, p) => acc + p.settleSec + p.measureSec, 0),
      lastFrameTs: 0,
      lastHudTs: 0,
      lastSparkTs: 0,
      nextSwapSec: STREAM_INTERVAL_SEC,
      workingMB: 0,
      allocMB: 0,
      baking: false,
      // Frames per display refresh: start with 2 (one frame never fills a 144 Hz refresh
      // on a fast GPU), calibrated in the warm-up and then fixed for the whole run.
      K: Math.min(MAX_FRAMES_PER_RAF, 2),
      calStage: 0,
      calNextSec: CALIBRATE_FIRST_SEC,
      calGpuMs: 0,
      calWallMs: 0,
      rafWallSum: 0,
      rafWallCount: 0,
      cpuWorkers: cpuCount > 0 ? this.cpuLoad.start(cpuCount) : 0,
      cpuWanted: cpuCount,
      cpuReduced: false
    };

    await this._enterPhase(0);
    if (this.state !== 'RUNNING' || this.runToken !== myToken) return;
    this.activeRun.lastFrameTs = performance.now();
    requestAnimationFrame((ts) => this._tick(ts, myToken));
  }

  async _enterPhase(phaseIdx) {
    const run = this.activeRun;
    if (!run || this.state !== 'RUNNING') return;

    const phase = run.mode.phases[phaseIdx];
    run.phaseIdx = phaseIdx;
    run.phaseTime = 0;
    run.settled = false;
    run.baking = true;

    const hotUnits = unitsForWorkingSetGB(phase.hotGB);
    const totalUnits = hotUnits + COLD_RESERVE_UNITS;

    if (this.vramPool.allocatedCount > totalUnits) {
      this.benchScene.clearSlots();
      this.vramPool.trimTo(totalUnits);
    }

    if (totalUnits > this.vramPool.allocatedCount) {
      const targetGB = (workingSetMB(totalUnits) / 1024).toFixed(2);
      this.ui.setBakeOverlay(true, `${phase.shortName}: запікання текстур на GPU до ${targetGB} ГБ...`, 0);
      const startUnits = this.vramPool.allocatedCount;
      const bakeRes = await this.vramPool.ensureUnitCount(totalUnits, (prog) => {
        const curGB = (workingSetMB(prog.unitsReady) / 1024).toFixed(2);
        this.ui.setBakeOverlay(
          true,
          `${phase.shortName}: запікання текстур (${prog.unitsReady - startUnits}/${totalUnits - startUnits} блоків · ${curGB} / ${targetGB} ГБ)`,
          prog.bakedLayers / Math.max(1, prog.totalLayers)
        );
      });
      this.ui.setBakeOverlay(false);
      if (!bakeRes.ok) {
        if (bakeRes.error !== 'aborted') this._handleVramWall(bakeRes.error);
        return;
      }
    }

    if (this.state !== 'RUNNING' || !this.activeRun || this.activeRun.token !== run.token) return;

    run.workingMB = workingSetMB(hotUnits);
    run.allocMB = workingSetMB(totalUnits);
    run.nextSwapSec = STREAM_INTERVAL_SEC;
    this.streamer.reset(totalUnits, hotUnits);
    this.benchScene.applySlots(this.vramPool, this.streamer);
    this.pipeline.setRenderMode(phase.render || 'native'); // 720p + upscale only in the DLSS phase
    this.benchScene.resetMotion();
    this.metrics.beginPhase(phase);
    this.gpuTimer.reset();
    this.profiler.reset();
    this.pipeline.resetHistory(); // camera jumps to the path start: no TAA / motion history
    run.calGpuMs = 0;
    run.calWallMs = 0;
    run.baking = false;
    run.lastFrameTs = performance.now();
  }

  /** Warm-up only: choose K so that the GPU always has a full refresh interval of work. */
  _calibrate(run, phase, wallMs) {
    if (phase.kind !== 'warmup' || !this.gpuTimer.enabled) return;
    run.calWallMs += wallMs;
    if (run.phaseTime < run.calNextSec) return;
    if (run.calStage === 0) {
      const gpuMs = this.gpuTimer.getRollingGpuMs();
      if (Number.isFinite(gpuMs) && gpuMs > 0) {
        const vsyncMs = 1000 / run.refreshHz;
        run.K = Math.max(1, Math.min(MAX_FRAMES_PER_RAF, Math.ceil((1.25 * vsyncMs) / gpuMs)));
        run.calStage = 1;
      }
    } else {
      const busy = run.calWallMs > 0 ? run.calGpuMs / run.calWallMs : 1;
      if (busy < TARGET_GPU_BUSY && run.K < MAX_FRAMES_PER_RAF) run.K++;
      // Still starved after a K increase: the simulated game threads take CPU time from the
      // browser's own render / GPU threads (a real game never starves its render thread).
      // Drop one load thread at a time; the report says so.
      if (busy < 0.9 && run.calStage >= 2 && run.cpuWorkers > 1) {
        run.cpuWorkers = this.cpuLoad.reduceTo(run.cpuWorkers - 1);
        run.cpuReduced = true;
      }
      run.calStage++;
    }
    run.calGpuMs = 0;
    run.calWallMs = 0;
    run.calNextSec = run.phaseTime + CALIBRATE_WINDOW_SEC;
  }

  _tick(now, token) {
    if (this.state !== 'RUNNING' || !this.activeRun || this.activeRun.token !== token) return;
    const run = this.activeRun;

    if (run.baking || this.isHidden) {
      run.lastFrameTs = now;
      requestAnimationFrame((ts) => this._tick(ts, token));
      return;
    }

    const wallMs = now - run.lastFrameTs;
    run.lastFrameTs = now;
    // Phase clock: ignore bogus gaps > 1.5 s (they are still recorded as stalls)
    const dt = (wallMs > 0 && wallMs < 1500 ? wallMs : 16.67) * 0.001;
    const phase = run.mode.phases[run.phaseIdx];
    const K = run.K;

    this.gpuTimer.poll(this._onGpuSample);
    this.profiler.poll(this.gpuTimer.lastDisjoint, this._onGpuSample);

    for (let i = 0; i < K; i++) {
      const t = run.phaseTime + (dt * (i + 1)) / K;
      if (!run.settled && t >= phase.settleSec) {
        run.settled = true;
        this.metrics.markSettled();
      }
      // Camera stands at the path start while settling: equal windows = identical frames
      this.benchScene.update(Math.max(0, t - phase.settleSec));

      // Texture streaming (one unit out, one in); static-level phases keep their textures
      let swapped = false;
      while (phase.stream !== false && t >= run.nextSwapSec) {
        run.nextSwapSec += STREAM_INTERVAL_SEC;
        swapped = this.streamer.rotate() || swapped;
      }
      if (swapped) this.benchScene.applySlots(this.vramPool, this.streamer);

      const tag = this.metrics.nextFrameTag();
      if (this.metrics.isSettled && (this.frameNo++ % PROFILE_EVERY) === 0 && this.profiler.canBegin) {
        this.profiler.beginFrame(tag);
        this.pipeline.renderFrame(this.profiler);
        this.profiler.endFrame();
      } else {
        this.gpuTimer.begin(tag);
        this.pipeline.renderFrame(null);
        this.gpuTimer.end();
      }
    }
    this.pipeline.present();

    if (wallMs > 0.5) {
      this.metrics.recordRaf(Math.min(wallMs, 10000), K);
      run.rafWallSum += wallMs;
      run.rafWallCount++;
    }
    run.phaseTime += dt;
    this._calibrate(run, phase, wallMs);

    if (now - run.lastHudTs >= 250) {
      const rafMs = run.rafWallCount > 0 ? run.rafWallSum / run.rafWallCount : NaN;
      run.lastHudTs = now;
      run.rafWallSum = 0;
      run.rafWallCount = 0;
      this.ui.updateHud({
        phase,
        elapsedPhaseSec: run.phaseTime,
        phaseTotalSec: phase.settleSec + phase.measureSec,
        totalRemainingSec: run.totalRunSec - (run.completedPriorSec + run.phaseTime),
        liveSnap: this.metrics.getLiveSnapshot(),
        gpuMs: this.gpuTimer.getRollingGpuMs(),
        rafMs,
        framesPerRaf: K,
        workingMB: run.workingMB,
        allocMB: run.allocMB
      });
    }

    if (now - run.lastSparkTs >= 100) {
      run.lastSparkTs = now;
      this.ui.drawSparkline(this.metrics);
    }

    if (run.phaseTime >= phase.settleSec + phase.measureSec) {
      this.metrics.finishPhase({
        workingMB: run.workingMB,
        allocMB: run.allocMB,
        framesPerRaf: K,
        passMs: this.profiler.takeAverages()
      });
      run.completedPriorSec += phase.settleSec + phase.measureSec;

      if (run.phaseIdx + 1 < run.mode.phases.length) {
        this._enterPhase(run.phaseIdx + 1).then(() => {
          if (this.state === 'RUNNING' && this.activeRun && this.activeRun.token === token) {
            requestAnimationFrame((ts) => this._tick(ts, token));
          }
        });
      } else {
        this._finishBenchmark();
      }
      return;
    }

    requestAnimationFrame((ts) => this._tick(ts, token));
  }

  /** OOM / context loss. Idempotent: only the first call while RUNNING has an effect. */
  _handleVramWall(reason) {
    if (this.state !== 'RUNNING' || !this.activeRun) return;
    const run = this.activeRun;
    const phase = run.mode.phases[run.phaseIdx];
    const allocMB = workingSetMB(this.vramPool.allocatedCount);
    this.metrics.vramWallInfo = { reason, allocMB, phaseId: phase ? phase.id : null };
    // No-op if the failing phase had not started recording yet (failed while baking)
    this.metrics.finishPhase({
      workingMB: run.workingMB || allocMB,
      allocMB: run.allocMB || allocMB,
      framesPerRaf: run.K,
      abortedReason: reason,
      passMs: this.contextLost ? null : this.profiler.takeAverages()
    });
    this.ui.setBakeOverlay(false);
    this._finishBenchmark();
  }

  _finishBenchmark() {
    const run = this.activeRun;
    this.state = 'REPORT';
    this.activeRun = null;
    this.cpuLoad.stop();

    // Free the heavy texture units as soon as results are collected
    if (!this.contextLost) this._releaseUnits();

    const report = this.metrics.buildFinalReport({
      laptopLabel: this.ui.getLaptopLabel(),
      modeId: run ? run.modeId : 'full',
      presetId: run ? run.presetId : DEFAULT_PRESET,
      cpuWorkers: run ? run.cpuWorkers : 0,
      cpuWanted: run ? run.cpuWanted : 0,
      framesPerRaf: run ? run.K : 1,
      preflight: this.preflight,
      gpuTimer: this.gpuTimer
    });
    if (!this.contextLost) {
      this.gpuTimer.reset();
      this.profiler.reset();
    }
    this.ui.renderReport(report, this.metrics.timeline);
  }

  abortBenchmark() {
    this.runToken++;
    this.vramPool.abort();
    this.cpuLoad.stop();
    this.ui.setBakeOverlay(false);
    this.activeRun = null;
    this._releaseUnits();
    this.gpuTimer.reset();
    this.profiler.reset();
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }

  resetToPreflight() {
    if (this.contextLost) {
      window.location.reload();
      return;
    }
    this._releaseUnits();
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__novabench = new NovaBenchApp();
});
