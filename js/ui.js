/**
 * NovaBench 3D — UI Controller, Frame-Time Sparkline & Side-by-Side Comparison (v3)
 * Decoupled from the hot render loop: HUD text updates at 4 Hz via textContent,
 * sparkline draws at 10 Hz onto a tiny dedicated 2D canvas (3 batched paths).
 */

import { decodeCompareCode } from './metrics.js?v=3.3.1';
import { TIE_THRESHOLD_PCT, KNEE_TIE_GB, BENCH_VERSION, DEFAULT_PRESET } from './config.js?v=3.3.1';
import { GAMES, GAMES_UPDATED, cardEquivalentGB, gameVerdict, needText } from './games.js?v=3.3.1';

const PRESET_NAMES = { game: 'Ігровий High', extreme: 'Extreme' };

export class BenchUI {
  constructor() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      screenPreflight: $('screen-preflight'),
      screenRunning: $('screen-running'),
      screenReport: $('screen-report'),

      pfGpuName: $('pf-gpu-name'),
      pfGpuBadge: $('pf-gpu-badge'),
      pfOptimusAlert: $('pf-optimus-alert'),
      pfPowerAlert: $('pf-power-alert'),
      pfPowerText: $('pf-power-text'),
      pfRefresh: $('pf-refresh'),
      pfApi: $('pf-api'),
      pfTimer: $('pf-timer'),
      pfWebgpu: $('pf-webgpu'),
      pfScreen: $('pf-screen'),
      inputLabel: $('input-laptop-label'),
      selectPreset: $('select-load-preset'),
      inputCpuLoad: $('input-cpu-load'),
      modeRadios: document.querySelectorAll('input[name="run-mode"]'),
      btnStart: $('btn-start'),
      btnFullscreen: $('btn-fullscreen'),
      smiCmdInput: $('pf-smi-cmd'),
      btnCopySmi: $('btn-copy-smi'),

      hudPhaseName: $('hud-phase-name'),
      hudPhaseDesc: $('hud-phase-desc'),
      hudTimer: $('hud-timer'),
      hudProgressFill: $('hud-progress-fill'),
      hudFps: $('hud-fps'),
      hudMs: $('hud-ms'),
      hudGpuMs: $('hud-gpu-ms'),
      hudGpuLoad: $('hud-gpu-load'),
      hudLow1: $('hud-low1'),
      hudVram: $('hud-vram'),
      hudSparkCanvas: $('hud-sparkline'),
      bakeOverlay: $('bake-overlay'),
      bakeText: $('bake-text'),
      bakeBarFill: $('bake-bar-fill'),
      btnAbort: $('btn-abort'),

      repTitle: $('rep-title'),
      repSubtitle: $('rep-subtitle'),
      repSpeed: $('rep-speed'),
      repDlss: $('rep-dlss'),
      repGamesBody: $('rep-games-body'),
      repGamesNote: $('rep-games-note'),
      repModern: $('rep-modern'),
      repKnee: $('rep-knee'),
      repThermal: $('rep-thermal'),
      repDiagnosis: $('rep-diagnosis'),
      repTableBody: $('rep-table-body'),
      repTimelineCanvas: $('rep-timeline-canvas'),
      repCodeBox: $('rep-compare-code'),
      btnCopyCode: $('btn-copy-code'),
      btnExportJson: $('btn-export-json'),
      btnOpenCompare: $('btn-open-compare'),
      btnRerun: $('btn-rerun'),

      compareDialog: $('compare-dialog'),
      compareInput: $('compare-code-input'),
      compareBtnRun: $('btn-run-compare'),
      compareBtnClose: $('btn-close-compare'),
      compareError: $('compare-error'),
      compareResult: $('compare-result')
    };

    const versionEl = $('app-version');
    if (versionEl) versionEl.textContent = `v${BENCH_VERSION}`;

    this.sparkCtx = this.el.hudSparkCanvas.getContext('2d');
    this.lastReport = null;
    this._bindEvents();
  }

  showScreen(name) {
    this.el.screenPreflight.hidden = name !== 'preflight';
    this.el.screenRunning.hidden = name !== 'running';
    this.el.screenReport.hidden = name !== 'report';
  }

  getSelectedMode() {
    for (const r of this.el.modeRadios) if (r.checked) return r.value;
    return 'full';
  }

  getSelectedPreset() {
    return this.el.selectPreset ? this.el.selectPreset.value : DEFAULT_PRESET;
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

    if (pf.powerInfo.supported && pf.powerInfo.charging === false) {
      this.el.pfPowerAlert.hidden = false;
      this.el.pfPowerText.textContent = `Ноутбук працює від батареї (${pf.powerInfo.level}%)! Від акумулятора RTX 3050 обмежується до 20–30 Вт — підключіть рідний блок живлення в розетку перед стартом!`;
    } else {
      this.el.pfPowerAlert.hidden = true;
    }

    this.el.pfRefresh.textContent = `${pf.refreshHz} Гц (рендер поза екраном 1920×1080, VSync не обмежує)`;
    this.el.pfApi.textContent = `WebGL2 · ${pf.browser} · Units: ${pf.maxTexUnits} · MRT: ${pf.maxDrawBuffers} · AF: ${pf.maxAniso}× · CPU потоків: ${pf.cpuThreads || '?'}`;
    this.el.pfTimer.textContent = pf.hasTimerQuery
      ? 'EXT_disjoint_timer_query_webgl2 (активний)'
      : 'Недоступний — точність нижча (оцінка за частотою оновлення)';
    this.el.pfWebgpu.textContent = pf.webgpuStatus;
    this.el.pfScreen.textContent = pf.screenCss;

    this.el.btnStart.disabled = !pf.capabilitiesOk;
    if (!pf.capabilitiesOk) {
      this.el.btnStart.textContent = 'WebGL2 не підтримує HalfFloat-цілі / MRT / масиви текстур 2K';
    }
  }

  setBakeOverlay(visible, text = '', progress01 = 0) {
    this.el.bakeOverlay.hidden = !visible;
    if (visible) {
      this.el.bakeText.textContent = text;
      this.el.bakeBarFill.style.width = `${Math.round(Math.min(1, Math.max(0, progress01)) * 100)}%`;
    }
  }

  updateHud({ phase, elapsedPhaseSec, phaseTotalSec, totalRemainingSec, liveSnap, gpuMs, rafMs, framesPerRaf, workingMB, allocMB }) {
    const settling = elapsedPhaseSec < phase.settleSec;
    this.el.hudPhaseName.textContent = `${phase.name}${settling ? ' — стабілізація' : ''}`;
    this.el.hudPhaseDesc.textContent = phase.desc;
    const pct = Math.min(100, Math.max(0, (elapsedPhaseSec / phaseTotalSec) * 100));
    this.el.hudProgressFill.style.width = `${pct.toFixed(1)}%`;

    const rem = Math.max(0, totalRemainingSec);
    this.el.hudTimer.textContent = `Залишилось ${Math.floor(rem / 60)}:${String(Math.floor(rem % 60)).padStart(2, '0')}`;

    this.el.hudFps.textContent = liveSnap.fps > 0 ? `${liveSnap.fps.toFixed(1)} ×${framesPerRaf}` : '—';
    this.el.hudMs.textContent = liveSnap.ms > 0 ? `${liveSnap.ms.toFixed(1)} ms` : '—';
    const hasGpu = Number.isFinite(gpuMs);
    this.el.hudGpuMs.textContent = hasGpu ? `${gpuMs.toFixed(1)} ms` : 'n/a';

    if (hasGpu && Number.isFinite(rafMs) && rafMs > 0) {
      const loadPct = Math.min(100, Math.max(0, Math.round(((gpuMs * framesPerRaf) / rafMs) * 100)));
      this.el.hudGpuLoad.textContent = `${loadPct}%`;
      this.el.hudGpuLoad.className = `mono ${loadPct >= 93 ? 'text-ok' : loadPct >= 80 ? 'text-warn' : 'text-danger'}`;
    } else {
      this.el.hudGpuLoad.textContent = 'n/a';
      this.el.hudGpuLoad.className = 'mono';
    }

    this.el.hudLow1.textContent = liveSnap.minFps > 0 ? liveSnap.minFps.toFixed(1) : '—';
    this.el.hudVram.textContent = `кадр ${(workingMB / 1024).toFixed(2)} ГБ (усього ${(allocMB / 1024).toFixed(2)})`;
  }

  drawSparkline(metrics) {
    const canvas = this.el.hudSparkCanvas;
    const ctx = this.sparkCtx;
    const w = canvas.width;
    const h = canvas.height;

    ctx.fillStyle = 'rgba(10, 14, 22, 0.92)';
    ctx.fillRect(0, 0, w, h);

    const maxMs = 80;
    ctx.lineWidth = 1;
    for (const [ms, col] of [[16.67, 'rgba(56, 211, 159, 0.35)'], [33.33, 'rgba(245, 158, 11, 0.45)']]) {
      const y = h - (ms / maxMs) * h;
      ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const n = metrics.sparkCount;
    if (n < 2) return;
    ctx.lineWidth = 1.6;
    const size = metrics.sparkSize;
    const stepX = w / (size - 1);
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
    this.el.repSubtitle.textContent = `${report.gpu} · ${report.backend} · ${report.browser} · 1920×1080 ${PRESET_NAMES[report.preset] || report.preset} · ` +
      `${report.mode === 'express' ? 'Швидкий' : 'Повний'} режим · ${report.refreshHz} Гц × ${report.framesPerRaf} кадр./оновл. · ` +
      `CPU-навантаження: ${report.cpuWorkers ? `${report.cpuWorkers} потоки` : 'вимк.'} · v${report.v}`;

    this.el.repSpeed.textContent = report.speedScore.toFixed(1);
    this.el.repDlss.textContent = report.dlssFps != null
      ? `З DLSS Quality (720p→1080p): ${report.dlssFps.toFixed(1)} FPS${report.dlssGainPct != null ? ` (+${report.dlssGainPct.toFixed(0)}%)` : ''}`
      : '';
    this.el.repModern.textContent = report.modernScore.toFixed(1);

    const knee = kneeText(report.kneeGB, report.kneeAll, report.phases);
    this.el.repKnee.textContent = knee;
    const kv = report.kneeGB ?? 0;
    this.el.repKnee.className = `kpi-value mono ${report.kneeAll || kv >= 5.0 ? 'text-ok' : kv >= 4.0 ? 'text-warn' : 'text-danger'}`;

    if (report.stabilityPct != null) {
      this.el.repThermal.textContent = `${report.stabilityPct.toFixed(1)}%`;
      this.el.repThermal.className = `kpi-value mono ${report.stabilityPct < 93 ? 'text-warn' : 'text-ok'}`;
    } else {
      this.el.repThermal.textContent = 'n/a';
      this.el.repThermal.className = 'kpi-value mono';
    }

    const diag = document.createDocumentFragment();
    for (const d of report.diagnosis) {
      const div = document.createElement('div');
      div.className = `diag-item diag-${d.level}`;
      div.textContent = d.text;
      diag.appendChild(div);
    }
    this.el.repDiagnosis.replaceChildren(diag);

    const fmt = (v) => (Number.isFinite(v) ? v.toFixed(1) : 'n/a');
    const rows = document.createDocumentFragment();
    for (const p of report.phases) {
      const tr = document.createElement('tr');
      const cells = [
        p.abortedReason ? `${p.name} (перервано)` : p.name,
        `${(p.workingMB / 1024).toFixed(2)} ГБ`,
        fmt(p.avgFps),
        fmt(p.low1TimeFps),
        fmt(p.low1Fps),
        `${fmt(p.low1First)} / ${fmt(p.low1Second)}`,
        `${fmt(p.stutterPct)}%`,
        Number.isFinite(p.avgMs) && p.avgMs > 0 ? `${p.avgMs.toFixed(1)} ms` : 'n/a',
        p.busyPct != null ? `${p.busyPct.toFixed(0)}%` : 'n/a',
        fmt(p.score)
      ];
      cells.forEach((val, idx) => {
        const td = document.createElement('td');
        td.textContent = val;
        if (idx === 6) td.className = p.stutterPct >= 3 ? 'text-danger' : p.stutterPct >= 1 ? 'text-warn' : '';
        if (idx === 8 && p.busyPct != null && p.busyPct < 90) td.className = 'text-warn';
        if (idx === 0 && (p.kind === 'step' || p.kind === 'static') && p.smooth === false) td.className = 'text-danger';
        tr.appendChild(td);
      });
      rows.appendChild(tr);
    }
    this.el.repTableBody.replaceChildren(rows);

    this._renderGames(report);
    this.el.repCodeBox.value = report.compareCode;
    this._drawTimelineChart(timeline, report.phases);
  }

  _drawTimelineChart(timeline, phases) {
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

    let peak = 40;
    for (const pt of timeline) if (pt.maxMs > peak) peak = pt.maxMs;
    const maxY = Math.min(250, Math.ceil(peak / 20) * 20);
    const names = Object.fromEntries(phases.map((p) => [p.index, p.shortName]));
    const hue = (pi) => (pi * 47) % 360;

    const n = timeline.length;
    const xAt = (i) => padL + (i / (n - 1)) * pw;
    let runStart = 0;
    ctx.font = '10px system-ui, sans-serif';
    for (let i = 1; i <= n; i++) {
      if (i === n || timeline[i].phaseIndex !== timeline[runStart].phaseIndex) {
        const pi = timeline[runStart].phaseIndex;
        const x0 = padL + (runStart / n) * pw;
        const x1 = padL + (i / n) * pw;
        ctx.fillStyle = `hsla(${hue(pi)}, 70%, 55%, 0.08)`;
        ctx.fillRect(x0, padT, x1 - x0, ph);
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(names[pi] || `P${pi}`, x0 + 3, padT + 12);
        runStart = i;
      }
    }

    ctx.font = '10px monospace';
    for (const r of [
      { ms: 16.67, label: '16.6ms (60 FPS)', col: 'rgba(56, 211, 159, 0.45)' },
      { ms: 33.33, label: '33.3ms (30 FPS)', col: 'rgba(245, 158, 11, 0.55)' }
    ]) {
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
      ctx.fillText(r.label, w - padR - 100, y - 4);
    }

    ctx.fillStyle = '#64748b';
    for (let v = 0; v <= maxY; v += maxY / 4) {
      const y = padT + ph - (v / maxY) * ph;
      ctx.fillText(`${Math.round(v)}ms`, 4, y + 3);
    }

    // Max-spike bars (batched: 2 paths instead of one stroke per bucket)
    ctx.lineWidth = 1.5;
    for (const spike of [false, true]) {
      ctx.strokeStyle = spike ? 'rgba(239, 68, 68, 0.5)' : 'rgba(148, 163, 184, 0.25)';
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const pt = timeline[i];
        if ((pt.maxMs > 2.5 * pt.avgMs && pt.maxMs > 25) !== spike) continue;
        const x = xAt(i);
        ctx.moveTo(x, padT + ph - Math.min(1, pt.avgMs / maxY) * ph);
        ctx.lineTo(x, padT + ph - Math.min(1, pt.maxMs / maxY) * ph);
      }
      ctx.stroke();
    }

    // Average frame-time line, one path per phase
    ctx.lineWidth = 2;
    let start = 0;
    for (let i = 1; i <= n; i++) {
      if (i === n || timeline[i].phaseIndex !== timeline[start].phaseIndex) {
        ctx.strokeStyle = `hsl(${hue(timeline[start].phaseIndex)}, 80%, 62%)`;
        ctx.beginPath();
        for (let k = start; k < i; k++) {
          const y = padT + ph - Math.min(1, timeline[k].avgMs / maxY) * ph;
          if (k === start) ctx.moveTo(xAt(k), y);
          else ctx.lineTo(xAt(k), y);
        }
        ctx.stroke();
        start = i;
      }
    }
  }

  _bindEvents() {
    const copyWithFeedback = async (input, btn, label) => {
      try {
        await navigator.clipboard.writeText(input.value);
        btn.textContent = 'Скопійовано!';
        setTimeout(() => {
          btn.textContent = label;
        }, 1600);
      } catch {
        input.select();
        document.execCommand?.('copy');
      }
    };

    this.el.btnCopySmi.addEventListener('click', () => copyWithFeedback(this.el.smiCmdInput, this.el.btnCopySmi, 'Копіювати nvidia-smi'));
    this.el.btnCopyCode.addEventListener('click', () => copyWithFeedback(this.el.repCodeBox, this.el.btnCopyCode, 'Копіювати код'));

    this.el.btnExportJson.addEventListener('click', () => {
      if (!this.lastReport) return;
      const blob = new Blob([JSON.stringify(this.lastReport, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `novabench_${this.lastReport.label.replace(/[^a-z0-9_-]+/gi, '_')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000); // revoking synchronously can cancel the download
    });

    this.el.btnOpenCompare.addEventListener('click', () => {
      this.el.compareError.hidden = true;
      this.el.compareResult.replaceChildren();
      this.el.compareDialog.showModal();
    });

    this.el.compareBtnClose.addEventListener('click', () => this.el.compareDialog.close());

    this.el.compareBtnRun.addEventListener('click', () => {
      this.el.compareError.hidden = true;
      if (!this.lastReport) return;
      try {
        this._renderComparison(this.lastReport, decodeCompareCode(this.el.compareInput.value));
      } catch (err) {
        this.el.compareError.textContent = err.message;
        this.el.compareError.hidden = false;
      }
    });
  }

  _renderComparison(curr, other) {
    const majorMinor = (v) => String(v || '').split('.').slice(0, 2).join('.');
    if (majorMinor(other.v) !== majorMinor(curr.v || BENCH_VERSION)) {
      throw new Error(`Різні версії тесту (${curr.v} і ${other.v}) — результати непорівнювані. Пройдіть однакову версію на обох ноутбуках.`);
    }

    const nameA = `Поточний (${curr.label})`;
    const nameB = `Інший (${other.l})`;
    const n1 = (v) => (Number.isFinite(v) ? Number(v).toFixed(1) : '—');
    const pctDelta = (a, b) => {
      if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return '—';
      const d = ((a - b) / b) * 100;
      return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
    };
    // Symmetric relative difference; below TIE_THRESHOLD_PCT = tie (laptop run-to-run noise)
    const verdict = (a, b, lowerIsBetter = false) => {
      const va = Number(a) || 0;
      const vb = Number(b) || 0;
      if (va <= 0 && vb <= 0) return { w: 'tie', d: 0 };
      const d = ((va - vb) / ((va + vb) / 2)) * 100;
      if (Math.abs(d) < TIE_THRESHOLD_PCT) return { w: 'tie', d };
      return { w: (lowerIsBetter ? va < vb : va > vb) ? 'A' : 'B', d };
    };
    // Knee: absolute GB difference (unknown / below first step = 0)
    const kneeA = curr.kneeGB ?? 0;
    const kneeB = other.kn ?? 0;
    const kneeD = kneeA - kneeB;
    const kneeV = Math.abs(kneeD) < KNEE_TIE_GB ? { w: 'tie', d: kneeD } : { w: kneeD > 0 ? 'A' : 'B', d: kneeD };
    const nameOf = (w) => (w === 'A' ? nameA : nameB);
    const verdictText = (v, unit = '%') => (v.w === 'tie'
      ? `рівні (різниця ${Math.abs(v.d).toFixed(1)}${unit} — у межах похибки)`
      : `краще ${nameOf(v.w)} (на ${Math.abs(v.d).toFixed(1)}${unit})`);

    const rows = [];
    const addRow = (metric, a, b, { lowerIsBetter = false, suffix = '', rawA = null, rawB = null } = {}) => {
      const v = verdict(a, b, lowerIsBetter);
      const cls = v.w === 'tie' ? '' : (v.w === 'A' ? 'text-ok' : 'text-danger');
      rows.push([metric, rawA ?? `${n1(a)}${suffix}`, rawB ?? `${n1(b)}${suffix}`, pctDelta(a, b), cls]);
    };

    const speedV = verdict(curr.speedScore, other.s);
    const modernV = verdict(curr.modernScore, other.mo);
    addRow('Швидкість GPU (гра влазить у VRAM)', curr.speedScore, other.s);
    addRow('Сучасна гра 4.5–5.5 ГБ (оцінка)', curr.modernScore, other.mo);
    if (curr.dlssFps != null && other.df != null) addRow('З DLSS Quality (720p→1080p), FPS', curr.dlssFps, other.df);
    rows.push([
      'Ефективна VRAM для гри, ГБ на кадр',
      kneeText(curr.kneeGB, curr.kneeAll, curr.phases),
      kneeText(other.kn, other.ka === 1, other.p.map((r) => ({ kind: r[0].startsWith('s') ? 'step' : '', hotGB: r[1] }))),
      `${kneeD >= 0 ? '+' : ''}${kneeD.toFixed(1)} ГБ`,
      kneeV.w === 'tie' ? '' : (kneeV.w === 'A' ? 'text-ok' : 'text-danger')
    ]);
    if (curr.stabilityPct != null && other.st != null) addRow('Стабільність кінець/початок', curr.stabilityPct, other.st, { suffix: '%' });

    const otherMap = Object.fromEntries(other.p.map((row) => [row[0], row]));
    for (const p of curr.phases) {
      const o = otherMap[p.id];
      if (!o) continue;
      addRow(`${p.shortName} · FPS`, p.avgFps, o[2]);
      addRow(`${p.shortName} · 1% Low (час)`, p.low1TimeFps, o[3]);
      addRow(`${p.shortName} · фризи, % часу (менше = краще)`, p.stutterPct, o[4], { lowerIsBetter: true, suffix: '%' });
    }

    let summary;
    const heavyW = kneeV.w !== 'tie' ? kneeV.w : modernV.w;
    if (speedV.w === 'tie' && heavyW === 'tie') {
      summary = 'Різниця в межах похибки — обирайте за іншими критеріями (стан, охолодження, екран, ціна).';
    } else if (speedV.w === heavyW || heavyW === 'tie') {
      summary = heavyW === 'tie'
        ? `${nameOf(speedV.w)} швидший (на ${Math.abs(speedV.d).toFixed(0)}%); відеопам'яті обом вистачає однаково.`
        : `Загалом кращий: ${nameOf(speedV.w)} — і швидший, і з більшим запасом відеопам'яті.`;
    } else if (speedV.w === 'tie') {
      summary = `Швидкість однакова, але ${nameOf(heavyW)} має більший запас відеопам'яті — кращий для сучасних ігор.`;
    } else {
      summary = `${nameOf(speedV.w)} швидший на ${Math.abs(speedV.d).toFixed(0)}% в іграх, що влазять у відеопам'ять (старіші / кіберспорт / низькі текстури); ` +
        `${nameOf(heavyW)} — у сучасних іграх, яким потрібно понад ${n1(Math.min(kneeA, kneeB) || 4)} ГБ: без фризів і з високими текстурами. ` +
        'Для нових AAA на 1080p вирішальні VRAM і оцінка «Сучасна гра».';
    }

    const warnings = [];
    if (curr.mode !== (other.m === 'e' ? 'express' : 'full')) warnings.push('Різні режими (повний / швидкий) — порівнюйте лише спільні фази; ефективна VRAM має крок 0.5 / 1.0 ГБ.');
    if ((curr.preset === 'extreme' ? 'x' : 'g') !== other.pr) warnings.push('Різні профілі навантаження — результати непорівнювані.');
    if ((curr.cpuWorkers || 0) !== (other.c || 0)) warnings.push(`Різне навантаження CPU (${curr.cpuWorkers || 0} і ${other.c || 0} потоків).`);
    if (curr.backend !== other.b) warnings.push(`Різні графічні бекенди браузера (${curr.backend} і ${other.b}).`);
    if (other.br && curr.browser !== other.br) warnings.push(`Різні браузери / версії (${curr.browser} і ${other.br}).`);
    if (curr.charging === false || other.ch === 0) warnings.push('Один із ноутбуків працював від батареї — результат недійсний.');
    const busyLow = [[nameA, curr.minBusyPct], [nameB, other.bu]].filter(([, b]) => b != null && b < 90);
    for (const [nm, b] of busyLow) warnings.push(`${nm}: GPU завантажена лише на ${b.toFixed(0)}% — результат міг бути завищений.`);
    if (curr.refreshHz !== other.hz) warnings.push(`Різна частота екранів (${curr.refreshHz} і ${other.hz} Гц) — у v3 не впливає (рендер поза екраном), якщо GPU завантажена ≥ 90%.`);
    if (curr.vramWall) warnings.push(`${nameA}: тест зупинено через вичерпання відеопам'яті.`);
    if (other.vw) warnings.push(`${nameB}: тест зупинено через вичерпання відеопам'яті (~${other.vw} ГБ).`);

    const tableRows = rows
      .map(([metric, vA, vB, delta, cls]) =>
        `<tr><td>${escapeHtml(metric)}</td><td>${escapeHtml(String(vA))}</td><td>${escapeHtml(String(vB))}</td><td class="${cls}">${escapeHtml(delta)}</td></tr>`)
      .join('');

    this.el.compareResult.innerHTML = `
      <div class="compare-summary">
        <div><strong>Швидкість GPU (гра влазить):</strong> ${escapeHtml(verdictText(speedV))}</div>
        <div><strong>Сучасна гра 4.5–5.5 ГБ:</strong> ${escapeHtml(verdictText(modernV))}</div>
        <div><strong>Ефективна VRAM:</strong> ${escapeHtml(verdictText(kneeV, ' ГБ'))}</div>
        <div><strong>Висновок:</strong> <span class="text-ok">${escapeHtml(summary)}</span></div>
        ${warnings.map((w) => `<div class="text-warn">${escapeHtml(w)}</div>`).join('')}
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Метрика</th>
              <th>${escapeHtml(nameA)}</th>
              <th>${escapeHtml(nameB)}</th>
              <th>Різниця</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
      ${this._compareGamesHtml(curr, other, nameA, nameB)}
    `;
  }

  /** Card-size equivalent of a report (current) or a decoded compare code (other). */
  _cardGB(kneeGB, kneeAll, stepsGB) {
    const first = stepsGB.length ? Math.min(...stepsGB) : null;
    return { gb: cardEquivalentGB(kneeGB, kneeGB == null && stepsGB.length ? false : null, first), atLeast: Boolean(kneeAll) };
  }

  _renderGames(report) {
    const steps = report.phases.filter((p) => p.kind === 'step').map((p) => p.hotGB);
    const card = this._cardGB(report.kneeGB, report.kneeAll, steps);
    this.el.repGamesNote.textContent = card.gb == null
      ? 'Межу відеопам\'яті не виміряно — оцінка по іграх недоступна.'
      : `Ефективна відеопам'ять цього ноутбука ≈ ${card.atLeast ? '≥ ' : ''}${card.gb.toFixed(1)} ГБ (як у відеокарти такого обсягу). ` +
        `Відеопам'ять ідуть переважно на текстури: таблиця показує, яка якість текстур влізе без фризів (швидкість — окремо, оцінка «Швидкість GPU»). ` +
        `High у сучасних AAA зазвичай вимагає 8 ГБ. Потреби орієнтовні, з мінімальних / рекомендованих вимог і оглядів (станом на ${GAMES_UPDATED}); DLSS майже не зменшує пам'ять під текстури.`;
    const frag = document.createDocumentFragment();
    for (const g of GAMES) {
      const v = gameVerdict(card.gb, card.atLeast, g);
      const tr = document.createElement('tr');
      for (const [val, cls] of [[g.name, ''], [needText(g), ''], [v.text, v.level ? `text-${v.level}` : '']]) {
        const td = document.createElement('td');
        td.textContent = val;
        if (cls) td.className = cls;
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    }
    this.el.repGamesBody.replaceChildren(frag);
  }

  _compareGamesHtml(curr, other, nameA, nameB) {
    const a = this._cardGB(curr.kneeGB, curr.kneeAll, curr.phases.filter((p) => p.kind === 'step').map((p) => p.hotGB));
    const b = this._cardGB(other.kn, other.ka === 1, other.p.filter((r) => /^s\d/.test(r[0])).map((r) => r[1]));
    const rows = GAMES.map((g) => {
      const va = gameVerdict(a.gb, a.atLeast, g);
      const vb = gameVerdict(b.gb, b.atLeast, g);
      const cell = (v) => `<td class="${v.level ? `text-${v.level}` : ''}">${escapeHtml(v.text)}</td>`;
      return `<tr><td>${escapeHtml(g.name)}</td><td>${needText(g)}</td>${cell(va)}${cell(vb)}</tr>`;
    }).join('');
    const fmt = (c) => (c.gb == null ? 'н/д' : `${c.atLeast ? '≥ ' : '≈ '}${c.gb.toFixed(1)} ГБ`);
    return `
      <h4>Яка якість текстур влізе у відеопам'ять (1080p)</h4>
      <p class="subtitle">Еквівалент відеокарти: ${escapeHtml(nameA)} ${fmt(a)} · ${escapeHtml(nameB)} ${fmt(b)}. Потреби ігор орієнтовні (станом на ${GAMES_UPDATED}).</p>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Гра</th><th>VRAM Low / Medium / High, ГБ</th><th>${escapeHtml(nameA)}</th><th>${escapeHtml(nameB)}</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }
}

/** "≈ 4.0", "< 2.5" (failed at the first step) or "≥ 6.0" (all steps smooth). */
function kneeText(kneeGB, all, phases) {
  const steps = (phases || []).filter((p) => p.kind === 'step').map((p) => p.hotGB).sort((a, b) => a - b);
  if (all && kneeGB != null) return `≥ ${kneeGB.toFixed(1)}`;
  if (kneeGB != null) return `≈ ${kneeGB.toFixed(1)}`;
  return steps.length ? `< ${steps[0].toFixed(1)}` : 'n/a';
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
