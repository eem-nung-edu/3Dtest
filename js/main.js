/**
 * NovaBench 3D — Application State Machine & Fixed-Timestep Benchmark Runner
 *
 * Orchestrates:
 *   PREFLIGHT -> ASYNC GPU BAKING -> PHASE 0 (Warmup) -> PHASES 1..4 -> FINAL REPORT
 * Enforces internal 1920x1080 rendering, handles visibilitychange & webglcontextlost gracefully.
 */

import * as THREE from 'three';
import {
  RENDER_WIDTH,
  RENDER_HEIGHT,
  RUN_MODES,
  LOAD_PRESETS,
  estimateBenchVramMB
} from './config.js';
import { runPreflight } from './preflight.js';
import { VramPoolManager } from './vram-pool.js';
import { BenchmarkScene } from './scene-builder.js';
import { RenderPipeline } from './render-pipeline.js';
import { GpuTimerRing, MetricsRecorder } from './metrics.js';
import { BenchUI } from './ui.js';

class NovaBenchApp {
  constructor() {
    this.canvas = document.getElementById('bench-canvas');
    this.ui = new BenchUI();
    this.state = 'INIT'; // INIT | PREFLIGHT | RUNNING | REPORT
    this.preflight = null;
    this.runToken = 0;

    // WebGL2 renderer with explicit high-performance hint
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: false, // Handled by our 1080p HDR -> FXAA composite pass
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
    this.metrics = new MetricsRecorder();
    this.vramPool = new VramPoolManager(this.renderer);
    this.benchScene = new BenchmarkScene();
    this.pipeline = new RenderPipeline(this.renderer, this.benchScene);

    // Pause / focus / context-loss safety flags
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
      if (this.state === 'RUNNING' && this.activeRun) {
        this._handleVramWall('webglcontextlost');
      }
    });

    document.addEventListener('visibilitychange', () => {
      this.isHidden = document.hidden;
      if (this.state === 'RUNNING') {
        if (this.isHidden) {
          this.metrics.focusInterrupted = true;
        } else if (this.activeRun) {
          // Discard transition delta when returning from Alt-Tab
          this.activeRun.lastFrameTs = performance.now();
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
      if (this.state === 'PREFLIGHT') {
        this.startBenchmark();
      }
    });

    this.ui.el.btnAbort.addEventListener('click', () => {
      this.abortBenchmark();
    });

    this.ui.el.btnRerun.addEventListener('click', () => {
      this.resetToPreflight();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.state === 'RUNNING') {
        this.abortBenchmark();
      }
    });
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
    this.metrics.resetRun();
    this.gpuTimer.reset();
    this.vramPool.disposeAll();

    const totalRunSec = mode.phases.reduce((acc, p) => acc + p.durationSec, 0);

    this.activeRun = {
      token: myToken,
      modeId,
      presetId: preset.id,
      mode,
      phaseIdx: 0,
      phaseElapsedSec: 0,
      completedPriorSec: 0,
      totalRunSec,
      globalTimeSec: 0,
      lastFrameTs: 0,
      lastHudTs: 0,
      lastSparkTs: 0,
      currentVramMB: 0,
      baking: false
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

    // Trim pools down if stepping from Phase 3 (13 pools) -> Phase 4 (11 pools)
    if (this.vramPool.allocatedCount > phase.targetPools) {
      this.vramPool.trimTo(phase.targetPools);
    }

    const needMore = phase.targetPools > this.vramPool.allocatedCount;
    if (needMore) {
      const targetGB = (estimateBenchVramMB(phase.targetPools) / 1024).toFixed(2);
      this.ui.setBakeOverlay(
        true,
        `${phase.shortName}: запікання PBR-текстур на GPU до ${targetGB} ГБ VRAM...`,
        0
      );

      const bakeRes = await this.vramPool.ensurePoolCount(phase.targetPools, (prog) => {
        const curGB = (estimateBenchVramMB(prog.poolsReady) / 1024).toFixed(2);
        const pct = prog.bakedLayers / Math.max(1, prog.totalLayersToBake);
        this.ui.setBakeOverlay(
          true,
          `${phase.shortName}: запікання текстур (${prog.bakedLayers}/${prog.totalLayersToBake} шарів · ${curGB} / ${targetGB} ГБ VRAM)`,
          pct
        );
      });

      this.ui.setBakeOverlay(false);

      if (!bakeRes.ok) {
        if (bakeRes.error !== 'aborted') {
          this._handleVramWall(bakeRes.error);
        }
        return;
      }
    }

    if (this.state !== 'RUNNING' || !this.activeRun || this.activeRun.token !== run.token) return;

    run.currentVramMB = estimateBenchVramMB(phase.targetPools);
    this.benchScene.bindVramPools(this.vramPool, phase.targetPools);
    this.metrics.beginPhase(phase);
    this.gpuTimer.reset();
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

    // Ignore bogus first-frame / resume jumps > 1500ms
    const clampedMs = wallMs > 0 && wallMs < 1500 ? wallMs : 16.67;
    const dtSec = clampedMs * 0.001;

    const phase = run.mode.phases[run.phaseIdx];
    run.phaseElapsedSec += dtSec;
    run.globalTimeSec += dtSec;

    // Deterministic camera & lighting update
    // In Thermal Stress (p4_thermal), fly 3 identical full orbits with identical light/sway phase
    // so Orbit 1 (0..33%) and Orbit 3 (67..100%) render the EXACT same camera angles & pixels!
    const phaseProgress = Math.min(1, run.phaseElapsedSec / phase.durationSec);
    const isThermal = phase.id === 'p4_thermal';
    const camProgress = isThermal ? (phaseProgress * 3.0) % 1.0 : phaseProgress;
    const animTimeSec = isThermal ? camProgress * 18.0 : run.globalTimeSec;
    this.benchScene.update(camProgress, animTimeSec, phase.streaming);

    // Poll ALL completed GPU hardware timer queries (zero dropped samples!)
    this.gpuTimer.poll((ms) => this.metrics.recordGpuSample(ms));

    // Render full 1080p 3-CSM HDR pipeline wrapped in hardware GPU timer
    this.gpuTimer.begin();
    this.pipeline.renderFrame();
    this.gpuTimer.end();

    // Record wall frame telemetry (zero allocations)
    if (wallMs > 0.5 && wallMs < 1500) {
      this.metrics.recordFrame(wallMs);
    }

    // 4Hz HUD text update (every 250ms)
    if (now - run.lastHudTs >= 250) {
      run.lastHudTs = now;
      const totalElapsed = run.completedPriorSec + run.phaseElapsedSec;
      this.ui.updateHud({
        phase,
        elapsedPhaseSec: run.phaseElapsedSec,
        totalRemainingSec: run.totalRunSec - totalElapsed,
        liveSnap: this.metrics.getLiveSnapshot(),
        gpuMs: this.gpuTimer.getRollingGpuMs(),
        vramMB: run.currentVramMB
      });
    }

    // 10Hz Frametime sparkline canvas draw (every 100ms)
    if (now - run.lastSparkTs >= 100) {
      run.lastSparkTs = now;
      this.ui.drawSparkline(this.metrics);
    }

    // Check phase completion
    if (run.phaseElapsedSec >= phase.durationSec) {
      this.metrics.finishPhase(run.currentVramMB);
      run.completedPriorSec += phase.durationSec;

      if (run.phaseIdx + 1 < run.mode.phases.length) {
        this._enterPhase(run.phaseIdx + 1).then(() => {
          if (this.state === 'RUNNING' && this.activeRun && this.activeRun.token === token) {
            requestAnimationFrame((ts) => this._tick(ts, token));
          }
        });
        return;
      } else {
        this._finishBenchmark();
        return;
      }
    }

    requestAnimationFrame((ts) => this._tick(ts, token));
  }

  _handleVramWall(reason) {
    const vramMB = estimateBenchVramMB(this.vramPool.allocatedCount);
    this.metrics.vramWallInfo = { reason, vramMB };
    if (this.activeRun) {
      this.metrics.finishPhase(vramMB, reason);
    }
    this.ui.setBakeOverlay(false);
    this._finishBenchmark();
  }

  _finishBenchmark() {
    const modeId = this.activeRun ? this.activeRun.modeId : 'full';
    const presetId = this.activeRun ? this.activeRun.presetId : 'ultra';
    this.state = 'REPORT';
    this.activeRun = null;

    // Immediately free heavy VRAM pools once results are collected
    this.vramPool.disposeAll();
    this.gpuTimer.reset();

    const report = this.metrics.buildFinalReport({
      laptopLabel: this.ui.getLaptopLabel(),
      modeId,
      presetId,
      preflight: this.preflight
    });
    this.ui.renderReport(report, this.metrics.timeline);
  }

  abortBenchmark() {
    this.runToken++;
    this.vramPool.abort();
    this.ui.setBakeOverlay(false);
    this.activeRun = null;
    this.vramPool.disposeAll();
    this.gpuTimer.reset();
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }

  resetToPreflight() {
    if (this.contextLost) {
      window.location.reload();
      return;
    }
    this.vramPool.disposeAll();
    this.state = 'PREFLIGHT';
    this.ui.showScreen('preflight');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__novabench = new NovaBenchApp();
});
