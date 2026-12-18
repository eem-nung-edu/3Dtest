/**
 * NovaBench 3D — Application State Machine & Benchmark Runner (v2)
 *
 * PREFLIGHT -> [GPU bake] -> Warmup -> P1 base -> P2 edge -> P3 game 5 GB -> (P4 game 6.5 GB)
 *           -> P5 repeat -> REPORT
 * Internal 1920x1080 rendering; handles visibilitychange & webglcontextlost safely.
 */

import * as THREE from 'three';
import {
  RENDER_WIDTH,
  RENDER_HEIGHT,
  RUN_MODES,
  LOAD_PRESETS,
  POOL_ROTATE_SEC,
  CPU_LOAD_WORKERS,
  CPU_LOAD_BUSY_MS,
  estimateBenchVramMB
} from './config.js';
import { runPreflight } from './preflight.js';
import { VramPoolManager } from './vram-pool.js';
import { BenchmarkScene } from './scene-builder.js';
import { RenderPipeline } from './render-pipeline.js';
import { GpuTimerRing, MetricsRecorder, PassProfiler } from './metrics.js';
import { BenchUI } from './ui.js';

// Animation seconds per full camera path: the same path position always renders the same
// frame (lights, foliage) regardless of phase length -> P1 and P5 are directly comparable.
const PATH_ANIM_SEC = 40;
// Every Nth settled frame is profiled per pass instead of timed as a whole
const PROFILE_EVERY = 16;

/** Game-like CPU load: N busy worker threads (see cpu-load.worker.js). */
class CpuLoad {
  constructor() {
    this.workers = [];
  }

  start(count) {
    this.stop();
    for (let i = 0; i < count; i++) {
      try {
        const w = new Worker(new URL('./cpu-load.worker.js', import.meta.url));
        w.postMessage({ cmd: 'start', busyMs: CPU_LOAD_BUSY_MS });
        this.workers.push(w);
      } catch {
        break; // workers blocked (e.g. file://) -> run without CPU load, report says so
      }
    }
    return this.workers.length;
  }

  stop() {
    for (const w of this.workers) w.terminate();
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
      antialias: false, // FXAA pass instead
      powerPreference: 'high-performance',
      alpha: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false
    });
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(RENDER_WIDTH, RENDER_HEIGHT, false);

    this.gl = this.renderer.getContext();
    this.gpuTimer = new GpuTimerRing(this.gl);
    this.profiler = new PassProfiler(this.gl);
    this.frameNo = 0;
    this.metrics = new MetricsRecorder();
    this.vramPool = new VramPoolManager(this.renderer);
    this.benchScene = new BenchmarkScene();
    this.pipeline = new RenderPipeline(this.renderer, this.benchScene);
    this.cpuLoad = new CpuLoad();
    this._onGpuSample = (ms, tag) => this.metrics.recordGpuSample(ms, tag);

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

  async startBenchmark() {
    if (this.contextLost) {
      window.location.reload();
      return;
    }

    const modeId = this.ui.getSelectedMode();
    const presetId = this.ui.getSelectedPreset();
    const mode = RUN_MODES[modeId] || RUN_MODES.full;
    const preset = LOAD_PRESETS[presetId] || LOAD_PRESETS.ultra;
    const myToken = ++this.runToken;

    this.benchScene.setLoadPreset(preset);
    this.pipeline.setLoadPreset(preset);

    this.state = 'RUNNING';
    this.ui.showScreen('running');
    this.metrics.resetRun(this.preflight?.refreshHz || 60);
    this.gpuTimer.reset();
    this.gpuTimer.resetCounters();
    this.profiler.reset();
    this.vramPool.disposeAll();
    this.benchScene.invalidateBinding();

    const threads = navigator.hardwareConcurrency || 4;
    const cpuWanted = this.ui.getCpuLoadEnabled();
    const cpuCount = cpuWanted ? Math.min(CPU_LOAD_WORKERS, Math.max(1, threads - 2)) : 0;

    this.activeRun = {
      token: myToken,
      modeId,
      presetId: preset.id,
      mode,
      phaseIdx: 0,
      phaseElapsedSec: 0,
      completedPriorSec: 0,
      totalRunSec: mode.phases.reduce((acc, p) => acc + p.durationSec, 0),
      lastFrameTs: 0,
      lastHudTs: 0,
      lastSparkTs: 0,
      rotation: 0,
      vramMB: 0,
      hotVramMB: 0,
      baking: false,
      cpuWorkers: cpuCount > 0 ? this.cpuLoad.start(cpuCount) : 0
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
    run.phaseElapsedSec = 0;
    run.baking = true;

    if (this.vramPool.allocatedCount > phase.pools) {
      this.vramPool.trimTo(phase.pools);
    }

    if (phase.pools > this.vramPool.allocatedCount) {
      const targetGB = (estimateBenchVramMB(phase.pools) / 1024).toFixed(2);
      this.ui.setBakeOverlay(true, `${phase.shortName}: запікання текстур на GPU до ${targetGB} ГБ...`, 0);

      const bakeRes = await this.vramPool.ensurePoolCount(phase.pools, (prog) => {
        const curGB = (estimateBenchVramMB(prog.poolsReady) / 1024).toFixed(2);
        const pct = prog.bakedLayers / Math.max(1, prog.totalLayersToBake);
        this.ui.setBakeOverlay(
          true,
          `${phase.shortName}: запікання текстур (${prog.bakedLayers}/${prog.totalLayersToBake} шарів · ${curGB} / ${targetGB} ГБ)`,
          pct
        );
      });

      this.ui.setBakeOverlay(false);

      if (!bakeRes.ok) {
        if (bakeRes.error !== 'aborted') this._handleVramWall(bakeRes.error);
        return;
      }
    }

    if (this.state !== 'RUNNING' || !this.activeRun || this.activeRun.token !== run.token) return;

    run.vramMB = estimateBenchVramMB(phase.pools);
    run.hotVramMB = estimateBenchVramMB(phase.hotPools);
    run.rotation = 0;
    this.benchScene.bindVramPools(this.vramPool, phase.pools, phase.hotPools, 0);
    this.metrics.beginPhase(phase);
    this.gpuTimer.reset();
    this.profiler.reset();
    this.pipeline.resetHistory(); // camera jumps to the path start: no TAA history
    run.baking = false;
    run.lastFrameTs = performance.now();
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

    // Animation/phase clock: ignore bogus gaps > 1.5 s (they are still recorded as hitches)
    const dtSec = (wallMs > 0 && wallMs < 1500 ? wallMs : 16.67) * 0.001;
    const phase = run.mode.phases[run.phaseIdx];
    run.phaseElapsedSec += dtSec;

    const progress = Math.min(1, run.phaseElapsedSec / phase.durationSec);
    this.benchScene.update(progress, progress * PATH_ANIM_SEC);

    // Hot/cold working-set rotation (game phases only)
    if (phase.hotPools < phase.pools) {
      const rot = Math.floor(run.phaseElapsedSec / POOL_ROTATE_SEC);
      if (rot !== run.rotation) {
        run.rotation = rot;
        this.benchScene.bindVramPools(this.vramPool, phase.pools, phase.hotPools, rot);
      }
    }

    this.gpuTimer.poll(this._onGpuSample);
    this.profiler.poll(this.gpuTimer.lastDisjoint, this._onGpuSample);
    const tag = this.metrics.frameTag;
    if (this.metrics.isSettled && (this.frameNo++ % PROFILE_EVERY) === 0 && this.profiler.canBegin) {
      this.profiler.beginFrame(tag);
      this.pipeline.renderFrame(this.profiler);
      this.profiler.endFrame();
    } else {
      this.gpuTimer.begin(tag);
      this.pipeline.renderFrame(null);
      this.gpuTimer.end();
    }

    // Every frame is recorded (also multi-second stalls — they are the worst hitches)
    if (wallMs > 0.5) this.metrics.recordFrame(Math.min(wallMs, 10000));

    if (now - run.lastHudTs >= 250) {
      run.lastHudTs = now;
      this.ui.updateHud({
        phase,
        elapsedPhaseSec: run.phaseElapsedSec,
        totalRemainingSec: run.totalRunSec - (run.completedPriorSec + run.phaseElapsedSec),
        liveSnap: this.metrics.getLiveSnapshot(),
        gpuMs: this.gpuTimer.getRollingGpuMs(),
        vramMB: run.vramMB,
        hotVramMB: run.hotVramMB
      });
    }

    if (now - run.lastSparkTs >= 100) {
      run.lastSparkTs = now;
      this.ui.drawSparkline(this.metrics);
    }

    if (run.phaseElapsedSec >= phase.durationSec) {
      this.metrics.finishPhase(run.vramMB, { hotVramMB: run.hotVramMB, passMs: this.profiler.takeAverages() });
      run.completedPriorSec += phase.durationSec;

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
    const vramMB = estimateBenchVramMB(this.vramPool.allocatedCount);
    this.metrics.vramWallInfo = { reason, vramMB, phaseId: phase ? phase.id : null };
    // No-op if the failing phase had not started recording yet (failed while baking)
    this.metrics.finishPhase(run.vramMB || vramMB, {
      hotVramMB: run.hotVramMB || vramMB,
      abortedReason: reason,
      passMs: this.profiler.takeAverages()
    });
    this.ui.setBakeOverlay(false);
    this._finishBenchmark();
  }

  _finishBenchmark() {
    const run = this.activeRun;
    const modeId = run ? run.modeId : 'full';
    const presetId = run ? run.presetId : 'ultra';
    const cpuWorkers = run ? run.cpuWorkers : 0;
    this.state = 'REPORT';
    this.activeRun = null;
    this.cpuLoad.stop();

    // Free the heavy pools immediately once results are collected
    this.vramPool.disposeAll();
    this.benchScene.invalidateBinding();

    const report = this.metrics.buildFinalReport({
      laptopLabel: this.ui.getLaptopLabel(),
      modeId,
      presetId,
      cpuWorkers,
      preflight: this.preflight,
      gpuTimer: this.gpuTimer
    });
    this.gpuTimer.reset();
    this.profiler.reset();
    this.ui.renderReport(report, this.metrics.timeline);
  }

  abortBenchmark() {
    this.runToken++;
    this.vramPool.abort();
    this.cpuLoad.stop();
    this.ui.setBakeOverlay(false);
    this.activeRun = null;
    this.vramPool.disposeAll();
    this.benchScene.invalidateBinding();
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
    this.vramPool.disposeAll();
    this.benchScene.invalidateBinding();
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__novabench = new NovaBenchApp();
});
