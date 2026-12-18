/**
 * NovaBench 3D — UI Controller, 10Hz Frametime Sparkline & Side-by-Side Comparison
 * Strictly decoupled from hot render loop: HUD text updates at 4Hz via textContent,
 * sparkline draws at 10Hz onto a tiny dedicated 2D canvas.
 */

import { decodeCompareCode } from './metrics.js';
import { TIE_THRESHOLD_PCT, BENCH_VERSION } from './config.js';

export class BenchUI {
  constructor() {
    // Cached DOM references (zero querySelector inside render loop!)
    this.el = {
      screenPreflight: document.getElementById('screen-preflight'),
      screenRunning: document.getElementById('screen-running'),
      screenReport: document.getElementById('screen-report'),

      // Pre-flight elements
      pfGpuName: document.getElementById('pf-gpu-name'),
      pfGpuBadge: document.getElementById('pf-gpu-badge'),
      pfOptimusAlert: document.getElementById('pf-optimus-alert'),
      pfPowerAlert: document.getElementById('pf-power-alert'),
      pfPowerText: document.getElementById('pf-power-text'),
      pfRefresh: document.getElementById('pf-refresh'),
      pfApi: document.getElementById('pf-api'),
      pfTimer: document.getElementById('pf-timer'),
      pfWebgpu: document.getElementById('pf-webgpu'),
      pfScreen: document.getElementById('pf-screen'),
      inputLabel: document.getElementById('input-laptop-label'),
      selectPreset: document.getElementById('select-load-preset'),
      inputCpuLoad: document.getElementById('input-cpu-load'),
      modeRadios: document.querySelectorAll('input[name="run-mode"]'),
      btnStart: document.getElementById('btn-start'),
      btnFullscreen: document.getElementById('btn-fullscreen'),
      smiCmdInput: document.getElementById('pf-smi-cmd'),
      btnCopySmi: document.getElementById('btn-copy-smi'),

      // Live HUD elements
      hudPhaseName: document.getElementById('hud-phase-name'),
      hudPhaseDesc: document.getElementById('hud-phase-desc'),
      hudTimer: document.getElementById('hud-timer'),
      hudProgressFill: document.getElementById('hud-progress-fill'),
      hudFps: document.getElementById('hud-fps'),
      hudMs: document.getElementById('hud-ms'),
      hudGpuMs: document.getElementById('hud-gpu-ms'),
      hudGpuLoad: document.getElementById('hud-gpu-load'),
      hudLow1: document.getElementById('hud-low1'),
      hudVram: document.getElementById('hud-vram'),
      hudSparkCanvas: document.getElementById('hud-sparkline'),
      bakeOverlay: document.getElementById('bake-overlay'),
      bakeText: document.getElementById('bake-text'),
      bakeBarFill: document.getElementById('bake-bar-fill'),
      btnAbort: document.getElementById('btn-abort'),

      // Report elements
      repTitle: document.getElementById('rep-title'),
      repSubtitle: document.getElementById('rep-subtitle'),
      repEsports: document.getElementById('rep-esports'),
      repAaa: document.getElementById('rep-aaa'),
      repSpillover: document.getElementById('rep-spillover'),
      repThermal: document.getElementById('rep-thermal'),
      repDiagnosis: document.getElementById('rep-diagnosis'),
      repTableBody: document.getElementById('rep-table-body'),
      repTimelineCanvas: document.getElementById('rep-timeline-canvas'),
      repCodeBox: document.getElementById('rep-compare-code'),
      btnCopyCode: document.getElementById('btn-copy-code'),
      btnExportJson: document.getElementById('btn-export-json'),
      btnOpenCompare: document.getElementById('btn-open-compare'),
      btnRerun: document.getElementById('btn-rerun'),

      // Side-by-Side Compare Modal (<dialog>)
      compareDialog: document.getElementById('compare-dialog'),
      compareInput: document.getElementById('compare-code-input'),
      compareBtnRun: document.getElementById('btn-run-compare'),
      compareBtnClose: document.getElementById('btn-close-compare'),
      compareError: document.getElementById('compare-error'),
      compareResult: document.getElementById('compare-result')
    };

    this.sparkCtx = this.el.hudSparkCanvas.getContext('2d');
    this.lastReport = null;
    this._bindCompareEvents();
  }

  showScreen(name) {
    this.el.screenPreflight.hidden = name !== 'preflight';
    this.el.screenRunning.hidden = name !== 'running';
    this.el.screenReport.hidden = name !== 'report';
  }

  getSelectedMode() {
    for (const r of this.el.modeRadios) {
      if (r.checked) return r.value;
    }
    return 'full';
  }

  getSelectedPreset() {
    return this.el.selectPreset ? this.el.selectPreset.value : 'ultra';
  }

  getLaptopLabel() {
    return this.el.inputLabel.value.trim();
  }

  getCpuLoadEnabled() {
    return this.el.inputCpuLoad ? this.el.inputCpuLoad.checked : true;
  }

  renderPreflight(pf) {
    this.el.pfGpuName.textContent = pf.rendererStr;

    const badge = this.el.pfGpuBadge;
    badge.className = 'badge';
    if (pf.gpuClass === 'dgpu') {
      badge.textContent = 'Дискретна GPU OK';
      badge.classList.add('badge-ok');
      this.el.pfOptimusAlert.hidden = true;
    } else if (pf.gpuClass === 'igpu') {
      badge.textContent = 'УВАГА: Вбудована iGPU (Optimus)';
      badge.classList.add('badge-danger');
      this.el.pfOptimusAlert.hidden = false;
    } else if (pf.gpuClass === 'software') {
      badge.textContent = 'КРИТИЧНО: Програмний рендер';
      badge.classList.add('badge-danger');
      this.el.pfOptimusAlert.hidden = false;
    } else {
      badge.textContent = 'Перевірте модель GPU';
      badge.classList.add('badge-warn');
      this.el.pfOptimusAlert.hidden = false;
    }

    // AC Power check
    if (pf.powerInfo.supported && pf.powerInfo.charging === false) {
      this.el.pfPowerAlert.hidden = false;
      this.el.pfPowerText.textContent = `Ноутбук працює від батареї (${pf.powerInfo.level}%)! Від акумулятора RTX 3050 обмежується до 20–30 Вт — підключіть рідний блок живлення в розетку перед стартом!`;
    } else {
      this.el.pfPowerAlert.hidden = true;
    }

    this.el.pfRefresh.textContent = `${pf.refreshHz} Гц (рендер зафіксовано 1920×1080)`;
    this.el.pfApi.textContent = `WebGL2 · Units: ${pf.maxTexUnits} · Layers: ${pf.maxArrayLayers} · AF: ${pf.maxAniso}× · CPU потоків: ${pf.cpuThreads || '?'}`;
    this.el.pfTimer.textContent = pf.hasTimerQuery
      ? 'EXT_disjoint_timer_query_webgl2 (активний)'
      : 'Недоступний — цифри залежатимуть від частоти екрана';
    this.el.pfWebgpu.textContent = pf.webgpuStatus;
    this.el.pfScreen.textContent = pf.screenCss;

    this.el.btnStart.disabled = !pf.capabilitiesOk;
    if (!pf.capabilitiesOk) {
      this.el.btnStart.textContent = 'WebGL2 не підтримує HalfFloat-цілі / масиви текстур 2K';
    }
  }

  setBakeOverlay(visible, text = '', progress01 = 0) {
    this.el.bakeOverlay.hidden = !visible;
    if (visible) {
      this.el.bakeText.textContent = text;
      this.el.bakeBarFill.style.width = `${Math.round(Math.min(1, Math.max(0, progress01)) * 100)}%`;
    }
  }

  updateHud({ phase, elapsedPhaseSec, totalRemainingSec, liveSnap, gpuMs, vramMB, hotVramMB }) {
    this.el.hudPhaseName.textContent = phase.name;
    this.el.hudPhaseDesc.textContent = phase.desc;
    const pct = Math.min(100, Math.max(0, (elapsedPhaseSec / phase.durationSec) * 100));
    this.el.hudProgressFill.style.width = `${pct.toFixed(1)}%`;

    const remMin = Math.floor(Math.max(0, totalRemainingSec) / 60);
    const remSec = Math.floor(Math.max(0, totalRemainingSec) % 60);
    this.el.hudTimer.textContent = `Залишилось ${remMin}:${String(remSec).padStart(2, '0')}`;

    this.el.hudFps.textContent = liveSnap.fps > 0 ? liveSnap.fps.toFixed(1) : '—';
    this.el.hudMs.textContent = liveSnap.ms > 0 ? `${liveSnap.ms.toFixed(1)} ms` : '—';
    this.el.hudGpuMs.textContent = !Number.isNaN(gpuMs) ? `${gpuMs.toFixed(1)} ms` : 'n/a';

    if (!Number.isNaN(gpuMs) && liveSnap.ms > 0) {
      const loadPct = Math.min(100, Math.max(0, Math.round((gpuMs / liveSnap.ms) * 100)));
      this.el.hudGpuLoad.textContent = loadPct < 75 ? `${loadPct}% (VSync?)` : `${loadPct}%`;
      this.el.hudGpuLoad.className = `mono ${loadPct >= 90 ? 'text-ok' : loadPct >= 75 ? 'text-warn' : 'text-danger'}`;
    } else {
      this.el.hudGpuLoad.textContent = 'n/a';
      this.el.hudGpuLoad.className = 'mono';
    }

    this.el.hudLow1.textContent = liveSnap.minFps > 0 ? liveSnap.minFps.toFixed(1) : '—';
    this.el.hudVram.textContent = hotVramMB && hotVramMB < vramMB
      ? `${(vramMB / 1024).toFixed(2)} ГБ (кадр ${(hotVramMB / 1024).toFixed(2)})`
      : `${(vramMB / 1024).toFixed(2)} ГБ`;
  }

  drawSparkline(metrics) {
    const canvas = this.el.hudSparkCanvas;
    const ctx = this.sparkCtx;
    const w = canvas.width;
    const h = canvas.height;

    ctx.fillStyle = 'rgba(10, 14, 22, 0.92)';
    ctx.fillRect(0, 0, w, h);

    const maxMs = 80; // Y axis 0..80 ms
    const y16 = h - (16.67 / maxMs) * h;
    const y33 = h - (33.33 / maxMs) * h;

    // 60 FPS (16.6ms) green line & 30 FPS (33.3ms) amber line
    ctx.strokeStyle = 'rgba(56, 211, 159, 0.35)';
    ctx.beginPath();
    ctx.moveTo(0, y16);
    ctx.lineTo(w, y16);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
    ctx.beginPath();
    ctx.moveTo(0, y33);
    ctx.lineTo(w, y33);
    ctx.stroke();

    const n = metrics.sparkCount;
    if (n < 2) return;

    // 3 batched paths (one per colour) instead of one stroke per segment: ~80x fewer
    // canvas calls on the main thread during the measurement.
    ctx.lineWidth = 1.6;
    const stepX = w / (metrics.sparkSize - 1);
    const size = metrics.sparkSize;
    const startIdx = (metrics.sparkHead - n + size) % size;
    const colours = ['#38bdf8', '#f59e0b', '#ef4444'];
    for (let c = 0; c < 3; c++) {
      ctx.strokeStyle = colours[c];
      ctx.beginPath();
      for (let i = 1; i < n; i++) {
        const curr = metrics.sparkBuf[(startIdx + i) % size];
        const cls = curr > 45 ? 2 : (curr > 33.33 ? 1 : 0);
        if (cls !== c) continue;
        const prev = metrics.sparkBuf[(startIdx + i - 1) % size];
        ctx.moveTo((i - 1) * stepX, h - Math.min(1, prev / maxMs) * h);
        ctx.lineTo(i * stepX, h - Math.min(1, curr / maxMs) * h);
      }
      ctx.stroke();
    }
  }

  renderReport(report, timeline) {
    this.lastReport = report;
    this.showScreen('report');

    this.el.repTitle.textContent = `Звіт NovaBench 3D — ${report.label}`;
    const presetName = report.preset === 'extreme' ? 'Extreme AAA' : 'Ultra AAA';
    this.el.repSubtitle.textContent = `${report.gpu} · ${report.backend} · 1920×1080 ${presetName} · ` +
      `${report.mode === 'express' ? 'Швидкий' : 'Повний'} режим · ${report.refreshHz} Гц · ` +
      `CPU-навантаження: ${report.cpuWorkers ? `${report.cpuWorkers} потоки` : 'вимк.'} · v${report.v}`;

    // Scores are FPS-equivalents: (0.5 x Avg + 0.5 x 1% Low) x hitch penalty
    this.el.repAaa.textContent = report.heavyScore.toFixed(1);
    this.el.repEsports.textContent = report.fitScore.toFixed(1);
    if (report.spillPct != null) {
      this.el.repSpillover.textContent = `-${report.spillPct.toFixed(1)}%`;
      this.el.repSpillover.className = `kpi-value mono ${
        report.spillPct >= 35 ? 'text-danger' : report.spillPct >= 15 ? 'text-warn' : 'text-ok'
      }`;
    } else {
      this.el.repSpillover.textContent = 'n/a';
      this.el.repSpillover.className = 'kpi-value mono';
    }

    if (report.stabilityPct != null) {
      this.el.repThermal.textContent = `${report.stabilityPct.toFixed(1)}%`;
      this.el.repThermal.className = `kpi-value mono ${report.stabilityPct < 93 ? 'text-warn' : 'text-ok'}`;
    } else {
      this.el.repThermal.textContent = 'n/a';
      this.el.repThermal.className = 'kpi-value mono';
    }

    // Diagnosis banners
    this.el.repDiagnosis.innerHTML = '';
    for (const d of report.diagnosis) {
      const div = document.createElement('div');
      div.className = `diag-item diag-${d.level}`;
      div.textContent = d.text;
      this.el.repDiagnosis.appendChild(div);
    }

    // Per-phase telemetry table
    this.el.repTableBody.innerHTML = '';
    const timingLabel = { gpu: 'GPU-таймер', wall: 'Wall', 'wall+gpu': 'Wall (не GPU)' };
    const fmt = (v) => (Number.isFinite(v) ? v.toFixed(1) : 'n/a');
    for (const p of report.phases) {
      const tr = document.createElement('tr');
      const vram = p.hotVramMB && p.hotVramMB < p.vramMB
        ? `${(p.vramMB / 1024).toFixed(2)} (кадр ${(p.hotVramMB / 1024).toFixed(2)}) ГБ`
        : `${(p.vramMB / 1024).toFixed(2)} ГБ`;
      const cells = [
        p.abortedReason ? `${p.name} (перервано)` : p.name,
        vram,
        fmt(p.effAvgFps),
        fmt(p.effLow1Fps),
        p.hitchesPerMin.toFixed(1),
        Number.isFinite(p.avgGpuMs) ? `${p.avgGpuMs.toFixed(1)} ms` : 'n/a',
        `${fmt(p.avgFps)}${p.vsyncCapped ? ' (VSync)' : ''}`,
        fmt(p.low1Fps),
        timingLabel[p.timing] || p.timing
      ];
      cells.forEach((val, idx) => {
        const td = document.createElement('td');
        td.textContent = val;
        if (idx === 4 && p.hitchesPerMin >= 10) td.className = 'text-danger';
        else if (idx === 4 && p.hitchesPerMin >= 3) td.className = 'text-warn';
        if (idx === 6 && p.vsyncCapped) td.className = 'text-warn';
        if (idx === 8 && p.timing === 'wall+gpu') td.className = 'text-warn';
        tr.appendChild(td);
      });
      this.el.repTableBody.appendChild(tr);
    }

    this.el.repCodeBox.value = report.compareCode;
    this._drawTimelineChart(timeline);
  }

  _drawTimelineChart(timeline) {
    const canvas = this.el.repTimelineCanvas;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const padL = 44;
    const padR = 12;
    const padT = 16;
    const padB = 26;
    const pw = w - padL - padR;
    const ph = h - padT - padB;

    ctx.fillStyle = '#0c111b';
    ctx.fillRect(0, 0, w, h);

    if (!timeline || timeline.length < 2) return;

    // Auto-scale Y axis (minimum 60ms ceiling, expands if spikes hit 120-200ms)
    let peak = 60;
    for (const pt of timeline) {
      if (pt.maxMs > peak) peak = pt.maxMs;
    }
    const maxY = Math.min(250, Math.ceil(peak / 20) * 20);

    // Phase background tinting (P1 Core, P2 Med, P3 Thermal, P4 4.5GB High, P5 6.8GB Ultra)
    const phaseColors = {
      1: 'rgba(56, 189, 248, 0.08)',
      2: 'rgba(168, 85, 247, 0.08)',
      3: 'rgba(245, 158, 11, 0.08)',
      4: 'rgba(239, 68, 68, 0.10)',
      5: 'rgba(236, 72, 153, 0.12)'
    };
    const phaseLineColors = {
      1: '#38bdf8',
      2: '#a855f7',
      3: '#f59e0b',
      4: '#ef4444',
      5: '#ec4899'
    };

    const n = timeline.length;
    let runStart = 0;
    for (let i = 1; i <= n; i++) {
      if (i === n || timeline[i].phaseIndex !== timeline[runStart].phaseIndex) {
        const pi = timeline[runStart].phaseIndex;
        const x0 = padL + (runStart / n) * pw;
        const x1 = padL + (i / n) * pw;
        ctx.fillStyle = phaseColors[pi] || 'transparent';
        ctx.fillRect(x0, padT, x1 - x0, ph);

        ctx.fillStyle = '#94a3b8';
        ctx.font = '11px system-ui, sans-serif';
        ctx.fillText(`P${pi}`, x0 + 6, padT + 14);
        runStart = i;
      }
    }

    // Horizontal reference lines (16.6ms, 33.3ms, and grid)
    const refs = [
      { ms: 16.67, label: '16.6ms (60 FPS)', col: 'rgba(56, 211, 159, 0.45)' },
      { ms: 33.33, label: '33.3ms (30 FPS)', col: 'rgba(245, 158, 11, 0.55)' }
    ];
    ctx.font = '10px monospace';
    for (const r of refs) {
      if (r.ms > maxY) continue;
      const y = padT + ph - (r.ms / maxY) * ph;
      ctx.strokeStyle = r.col;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = r.col;
      ctx.fillText(r.label, padL + 4, y - 4);
    }

    // Y-axis labels
    ctx.fillStyle = '#64748b';
    for (let v = 0; v <= maxY; v += maxY / 4) {
      const y = padT + ph - (v / maxY) * ph;
      ctx.fillText(`${Math.round(v)}ms`, 4, y + 3);
    }

    // Draw max-spike bars (light translucent) to reveal PCIe micro-freezes unmistakably
    for (let i = 0; i < n; i++) {
      const pt = timeline[i];
      const x = padL + (i / (n - 1)) * pw;
      const yAvg = padT + ph - Math.min(1, pt.avgMs / maxY) * ph;
      const yMax = padT + ph - Math.min(1, pt.maxMs / maxY) * ph;
      ctx.strokeStyle = pt.maxMs > 45 ? 'rgba(239, 68, 68, 0.45)' : 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, yAvg);
      ctx.lineTo(x, yMax);
      ctx.stroke();
    }

    // Draw average frametime line
    ctx.lineWidth = 2;
    for (let i = 1; i < n; i++) {
      const p0 = timeline[i - 1];
      const p1 = timeline[i];
      const x0 = padL + ((i - 1) / (n - 1)) * pw;
      const x1 = padL + (i / (n - 1)) * pw;
      const y0 = padT + ph - Math.min(1, p0.avgMs / maxY) * ph;
      const y1 = padT + ph - Math.min(1, p1.avgMs / maxY) * ph;
      ctx.strokeStyle = phaseLineColors[p1.phaseIndex] || '#38bdf8';
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
  }

  _bindCompareEvents() {
    this.el.btnCopySmi.addEventListener('click', async () => {
      const cmd = this.el.smiCmdInput.value;
      try {
        await navigator.clipboard.writeText(cmd);
        this.el.btnCopySmi.textContent = 'Скопійовано!';
        setTimeout(() => {
          this.el.btnCopySmi.textContent = 'Копіювати nvidia-smi';
        }, 1600);
      } catch {
        this.el.smiCmdInput.select();
        document.execCommand?.('copy');
      }
    });

    this.el.btnCopyCode.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.el.repCodeBox.value);
        this.el.btnCopyCode.textContent = 'Скопійовано!';
        setTimeout(() => {
          this.el.btnCopyCode.textContent = 'Копіювати код';
        }, 1600);
      } catch {
        this.el.repCodeBox.select();
      }
    });

    this.el.btnExportJson.addEventListener('click', () => {
      if (!this.lastReport) return;
      const blob = new Blob([JSON.stringify(this.lastReport, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `novabench_${this.lastReport.label.replace(/[^a-z0-9_-]+/gi, '_')}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    this.el.btnOpenCompare.addEventListener('click', () => {
      this.el.compareError.hidden = true;
      this.el.compareResult.innerHTML = '';
      this.el.compareDialog.showModal();
    });

    this.el.compareBtnClose.addEventListener('click', () => {
      this.el.compareDialog.close();
    });

    this.el.compareBtnRun.addEventListener('click', () => {
      this.el.compareError.hidden = true;
      if (!this.lastReport) return;
      try {
        const other = decodeCompareCode(this.el.compareInput.value);
        this._renderComparison(this.lastReport, other);
      } catch (err) {
        this.el.compareError.textContent = err.message;
        this.el.compareError.hidden = false;
      }
    });
  }

  _renderComparison(curr, other) {
    const pctDelta = (a, b) => {
      if (!b || b <= 0) return '—';
      const d = ((a - b) / b) * 100;
      const sign = d >= 0 ? '+' : '';
      return `${sign}${d.toFixed(1)}%`;
    };
    const clsDelta = (a, b, lowerIsBetter = false) => {
      if (a === b) return '';
      const better = lowerIsBetter ? a < b : a > b;
      return better ? 'text-ok' : 'text-danger';
    };

    const majorMinor = (v) => String(v || '').split('.').slice(0, 2).join('.');
    if (majorMinor(other.v) !== majorMinor(curr.v || BENCH_VERSION)) {
      throw new Error(`Різні версії тесту (${curr.v} і ${other.v}) — результати непорівнювані. Пройдіть однакову версію на обох ноутбуках.`);
    }

    const nameA = `Поточний (${curr.label})`;
    const nameB = `Інший (${other.l})`;
    // Symmetric relative difference; below TIE_THRESHOLD_PCT = tie (laptop run-to-run noise)
    const verdict = (a, b, lowerIsBetter = false) => {
      const va = Number(a) || 0;
      const vb = Number(b) || 0;
      if (va <= 0 && vb <= 0) return { w: 'tie', d: 0 };
      const d = ((va - vb) / ((va + vb) / 2)) * 100;
      if (Math.abs(d) < TIE_THRESHOLD_PCT) return { w: 'tie', d };
      const aBetter = lowerIsBetter ? va < vb : va > vb;
      return { w: aBetter ? 'A' : 'B', d };
    };
    const verdictText = (v) => (v.w === 'tie'
      ? `рівні (різниця ${Math.abs(v.d).toFixed(1)}% — у межах похибки ±${TIE_THRESHOLD_PCT}%)`
      : `краще ${v.w === 'A' ? nameA : nameB} (на ${Math.abs(v.d).toFixed(1)}%)`);

    const otherMap = Object.fromEntries(other.p.map((row) => [row[0], row]));
    const n1 = (v) => (Number.isFinite(v) ? Number(v).toFixed(1) : '—');
    const rows = [];
    const addRow = (metric, a, b, lowerIsBetter = false, suffix = '') => {
      const v = verdict(a, b, lowerIsBetter);
      rows.push([metric, `${n1(a)}${suffix}`, `${n1(b)}${suffix}`, pctDelta(a, b), v.w === 'tie' ? '' : clsDelta(a, b, lowerIsBetter)]);
    };

    addRow('Ігри, що влазять у 4 ГБ (оцінка P1+P2)', curr.fitScore, other.f);
    addRow('Сучасна гра ~5 ГБ (оцінка P3)', curr.heavyScore, other.h);
    if (curr.extremeScore != null && other.x != null) addRow('Гра ~6.5 ГБ (оцінка P4)', curr.extremeScore, other.x);
    if (curr.spillPct != null && other.sp != null) addRow('Падіння 1% Low у грі 5 ГБ (менше = краще)', curr.spillPct, other.sp, true, '%');
    if (curr.stabilityPct != null && other.st != null) addRow('Стабільність кінець/початок', curr.stabilityPct, other.st, false, '%');

    for (const p of curr.phases) {
      const o = otherMap[p.id];
      if (!o) continue;
      addRow(`${p.shortName} · FPS`, p.effAvgFps, o[1]);
      addRow(`${p.shortName} · 1% Low`, p.effLow1Fps, o[2]);
      addRow(`${p.shortName} · фризів/хв (менше = краще)`, p.hitchesPerMin, o[3], true);
    }

    const fitV = verdict(curr.fitScore, other.f);
    const heavyV = verdict(curr.heavyScore, other.h);
    const nameOf = (w) => (w === 'A' ? nameA : nameB);
    let summary;
    if (fitV.w === 'tie' && heavyV.w === 'tie') {
      summary = 'Різниця в межах похибки — обирайте за іншими критеріями (стан, охолодження, екран, ціна).';
    } else if (fitV.w === heavyV.w) {
      summary = `Загалом швидший: ${nameOf(fitV.w)}.`;
    } else if (heavyV.w === 'tie') {
      summary = `${nameOf(fitV.w)} швидший в іграх, що влазять у 4 ГБ; у грі ~5 ГБ обидва рівні.`;
    } else if (fitV.w === 'tie') {
      summary = `${nameOf(heavyV.w)} швидший у сучасній грі ~5 ГБ; в іграх до 4 ГБ обидва рівні.`;
    } else {
      summary = `${nameOf(fitV.w)} швидший в іграх, що влазять у 4 ГБ (старіші / кіберспорт / низькі налаштування); ` +
        `${nameOf(heavyV.w)} — у сучасних іграх, яким потрібно більше 4 ГБ відеопам'яті. Для нових AAA на 1080p вирішальна друга оцінка.`;
    }

    const warnings = [];
    if (curr.mode !== (other.m === 'e' ? 'express' : 'full')) warnings.push('Різні режими (повний / швидкий) — порівнюйте лише спільні фази.');
    if ((curr.preset === 'extreme' ? 'x' : 'u') !== other.pr) warnings.push('Різні профілі навантаження (Ultra / Extreme) — результати непорівнювані.');
    if ((curr.cpuWorkers || 0) !== (other.c || 0)) warnings.push(`Різне навантаження CPU (${curr.cpuWorkers || 0} і ${other.c || 0} потоків).`);
    if (curr.backend !== other.b) warnings.push(`Різні графічні бекенди браузера (${curr.backend} і ${other.b}).`);
    if (curr.vramWall) warnings.push(`${nameA}: тест зупинено через вичерпання відеопам'яті.`);
    if (other.vw) warnings.push(`${nameB}: тест зупинено через вичерпання відеопам'яті (~${other.vw} ГБ).`);

    const tableRows = rows
      .map(
        ([metric, vA, vB, delta, cls]) =>
          `<tr><td>${escapeHtml(metric)}</td><td>${escapeHtml(String(vA))}</td><td>${escapeHtml(String(vB))}</td><td class="${cls}">${escapeHtml(delta)}</td></tr>`
      )
      .join('');

    this.el.compareResult.innerHTML = `
      <div class="compare-summary">
        <div><strong>Ігри, що влазять у 4 ГБ:</strong> ${escapeHtml(verdictText(fitV))}</div>
        <div><strong>Сучасна гра ~5 ГБ текстур:</strong> ${escapeHtml(verdictText(heavyV))}</div>
        <div><strong>Висновок:</strong> <span class="text-ok">${escapeHtml(summary)}</span></div>
        ${warnings.map((w) => `<div class="text-warn">${escapeHtml(w)}</div>`).join('')}
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Метрика</th>
              <th>Поточний (${escapeHtml(curr.label)})</th>
              <th>Інший (${escapeHtml(other.l)})</th>
              <th>Різниця</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    `;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
