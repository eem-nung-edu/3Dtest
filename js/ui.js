/**
 * NovaBench 3D — UI Controller, 10Hz Frametime Sparkline & Side-by-Side Comparison
 * Strictly decoupled from hot render loop: HUD text updates at 4Hz via textContent,
 * sparkline draws at 10Hz onto a tiny dedicated 2D canvas.
 */

import { decodeCompareCode } from './metrics.js';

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
    this.el.pfApi.textContent = `WebGL2 · Units: ${pf.maxTexUnits} · Layers: ${pf.maxArrayLayers} · AF: ${pf.maxAniso}×`;
    this.el.pfTimer.textContent = pf.hasTimerQuery
      ? 'EXT_disjoint_timer_query_webgl2 (активний)'
      : 'Недоступний (замір по Wall FrameTime < 60 FPS)';
    this.el.pfWebgpu.textContent = pf.webgpuStatus;
    this.el.pfScreen.textContent = pf.screenCss;

    this.el.btnStart.disabled = !pf.capabilitiesOk;
    if (!pf.capabilitiesOk) {
      this.el.btnStart.textContent = 'WebGL2 не підтримує HalfFloat / 2K текстури';
    }
  }

  setBakeOverlay(visible, text = '', progress01 = 0) {
    this.el.bakeOverlay.hidden = !visible;
    if (visible) {
      this.el.bakeText.textContent = text;
      this.el.bakeBarFill.style.width = `${Math.round(Math.min(1, Math.max(0, progress01)) * 100)}%`;
    }
  }

  updateHud({ phase, elapsedPhaseSec, totalRemainingSec, liveSnap, gpuMs, vramMB }) {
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

    this.el.hudLow1.textContent = liveSnap.low1Fps > 0 ? liveSnap.low1Fps.toFixed(1) : '—';
    this.el.hudVram.textContent = `${(vramMB / 1024).toFixed(2)} ГБ`;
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

    ctx.lineWidth = 1.6;
    const stepX = w / (metrics.sparkSize - 1);
    const startIdx = (metrics.sparkHead - n + metrics.sparkSize) % metrics.sparkSize;

    for (let i = 1; i < n; i++) {
      const prev = metrics.sparkBuf[(startIdx + i - 1) % metrics.sparkSize];
      const curr = metrics.sparkBuf[(startIdx + i) % metrics.sparkSize];
      const x0 = (i - 1) * stepX;
      const x1 = i * stepX;
      const y0 = h - Math.min(1, prev / maxMs) * h;
      const y1 = h - Math.min(1, curr / maxMs) * h;

      ctx.strokeStyle = curr > 45 ? '#ef4444' : (curr > 33.33 ? '#f59e0b' : '#38bdf8');
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
  }

  renderReport(report, timeline) {
    this.lastReport = report;
    this.showScreen('report');

    this.el.repTitle.textContent = `Звіт NovaBench 3D — ${report.label}`;
    const presetName = report.preset === 'extreme' ? 'Extreme AAA' : 'Ultra AAA';
    this.el.repSubtitle.textContent = `${report.gpu} · 1920×1080 ${presetName} · ${report.mode === 'express' ? 'Швидкий' : 'Повний'} режим · ${report.refreshHz} Гц`;

    this.el.repEsports.textContent = String(report.esportsIndex);
    this.el.repAaa.textContent = String(report.aaaIndex);
    this.el.repSpillover.textContent = `-${report.spilloverPenaltyPct.toFixed(1)}%`;
    this.el.repSpillover.className = `kpi-value ${
      report.spilloverPenaltyPct >= 35 ? 'text-danger' : report.spilloverPenaltyPct >= 18 ? 'text-warn' : 'text-ok'
    }`;

    if (report.thermalStabilityPct != null) {
      this.el.repThermal.textContent = `${report.thermalStabilityPct.toFixed(1)}%`;
      this.el.repThermal.className = `kpi-value ${
        report.thermalStabilityPct < 88 ? 'text-warn' : 'text-ok'
      }`;
    } else {
      this.el.repThermal.textContent = 'n/a';
      this.el.repThermal.className = 'kpi-value';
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
    for (const p of report.phases) {
      const tr = document.createElement('tr');
      const gpuFpsStr = Number.isNaN(p.avgGpuFps)
        ? 'n/a'
        : (!Number.isNaN(p.gpu1LowFps) ? `${p.avgGpuFps.toFixed(1)} / ${p.gpu1LowFps.toFixed(1)}` : p.avgGpuFps.toFixed(1));
      const fpsLabel = p.vsyncCapped
        ? `${p.avgFps.toFixed(1)} (VSync)`
        : (p.vsyncQuantized ? `${p.avgFps.toFixed(1)} (½VSync)` : p.avgFps.toFixed(1));
      const cells = [
        p.name,
        `${(p.vramMB / 1024).toFixed(2)} ГБ`,
        fpsLabel,
        p.low1Fps.toFixed(1),
        p.low01Fps.toFixed(1),
        `${p.p99Ms.toFixed(1)} ms`,
        Number.isNaN(p.avgGpuMs) ? 'n/a' : `${p.avgGpuMs.toFixed(1)} ms`,
        gpuFpsStr,
        `${p.stutterPct.toFixed(1)}%`
      ];
      cells.forEach((val, idx) => {
        const td = document.createElement('td');
        td.textContent = val;
        if (idx === 2 && (p.vsyncCapped || p.vsyncQuantized)) td.className = 'text-warn';
        if (idx === 3 && (p.id === 'p3_high' || p.id === 'p5_ultra7g') && p.stutterPct >= 15) {
          td.className = 'text-danger';
        }
        if (idx === 8 && p.stutterPct >= 15) {
          td.className = 'text-danger';
        }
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

    const otherMap = Object.fromEntries(other.p.map((row) => [row[0], row]));
    const rows = [
      ['Кіберспорт / Легкі ігри (Index)', curr.esportsIndex, other.ei, pctDelta(curr.esportsIndex, other.ei), clsDelta(curr.esportsIndex, other.ei)],
      ['Сучасні AAA-ігри (Index)', curr.aaaIndex, other.ai, pctDelta(curr.aaaIndex, other.ai), clsDelta(curr.aaaIndex, other.ai)],
      ['Spillover Penalty (менше = краще)', `${curr.spilloverPenaltyPct}%`, `${other.sp}%`, `${(curr.spilloverPenaltyPct - other.sp).toFixed(1)} п.п.`, clsDelta(curr.spilloverPenaltyPct, other.sp, true)]
    ];

    for (const p of curr.phases) {
      const o = otherMap[p.id];
      if (!o) continue;
      rows.push([
        `${p.shortName} · Avg FPS`,
        p.avgFps.toFixed(1),
        o[1].toFixed(1),
        pctDelta(p.avgFps, o[1]),
        clsDelta(p.avgFps, o[1])
      ]);
      rows.push([
        `${p.shortName} · 1% Low FPS`,
        p.low1Fps.toFixed(1),
        o[2].toFixed(1),
        pctDelta(p.low1Fps, o[2]),
        clsDelta(p.low1Fps, o[2])
      ]);
      if (!Number.isNaN(p.avgGpuFps) && o[5] > 0) {
        rows.push([
          `${p.shortName} · GPU FPS (без VSync)`,
          p.avgGpuFps.toFixed(1),
          o[5].toFixed(1),
          pctDelta(p.avgGpuFps, o[5]),
          clsDelta(p.avgGpuFps, o[5])
        ]);
      }
    }

    const winnerAaa = curr.aaaIndex >= other.ai ? curr.label : other.l;
    const winnerEsp = curr.esportsIndex >= other.ei ? curr.label : other.l;

    const tableRows = rows
      .map(
        ([metric, vA, vB, delta, cls]) =>
          `<tr><td>${escapeHtml(metric)}</td><td>${escapeHtml(String(vA))}</td><td>${escapeHtml(String(vB))}</td><td class="${cls}">${escapeHtml(delta)}</td></tr>`
      )
      .join('');

    this.el.compareResult.innerHTML = `
      <div class="compare-summary">
        <div><strong>Для сучасних AAA-ігор краще:</strong> <span class="text-ok">${escapeHtml(winnerAaa)}</span></div>
        <div><strong>Для кіберспорту / старих ігор краще:</strong> <span class="text-ok">${escapeHtml(winnerEsp)}</span></div>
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
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
