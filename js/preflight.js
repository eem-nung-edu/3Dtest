/**
 * NovaBench 3D — Pre-Flight Hardware & Environment Diagnostics
 * Catches NVIDIA Optimus iGPU fallback, battery-power throttling,
 * missing WebGL2 capabilities, and measures display refresh rate.
 */

import { UNIT_LAYERS, UNIT_TEX_SIZE } from './config.js?v=3.1.0';

function detectBrowser() {
  const ua = navigator.userAgent || '';
  const m = ua.match(/(Edg|OPR|Chrome|Firefox|Version)\/(\d+)/g);
  if (!m) return '?';
  const pick = (name) => m.find((s) => s.startsWith(name + '/'));
  const hit = pick('Edg') || pick('OPR') || pick('Chrome') || pick('Firefox') || pick('Version');
  return hit.replace('Edg/', 'Edge ').replace('OPR/', 'Opera ').replace('Version/', 'Safari ').replace('/', ' ');
}

export async function runPreflight(renderer) {
  const gl = renderer.getContext();

  let rendererStr = 'Unknown GPU';
  let vendorStr = 'Unknown Vendor';
  const dbgExt = gl.getExtension('WEBGL_debug_renderer_info');
  if (dbgExt) {
    rendererStr = gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) || rendererStr;
    vendorStr = gl.getParameter(dbgExt.UNMASKED_VENDOR_WEBGL) || vendorStr;
  } else {
    rendererStr = gl.getParameter(gl.RENDERER) || rendererStr;
    vendorStr = gl.getParameter(gl.VENDOR) || vendorStr;
  }

  const lower = rendererStr.toLowerCase();
  let gpuClass = 'unknown';
  if (/swiftshader|llvmpipe|software|microsoft basic/.test(lower)) {
    gpuClass = 'software';
  } else if (/nvidia|geforce|rtx|gtx|radeon rx/.test(lower)) {
    gpuClass = 'dgpu';
  } else if (/intel|uhd|iris|radeon\(tm\) graphics|vega|apple/.test(lower)) {
    gpuClass = 'igpu';
  }

  const maxTexUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
  const maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
  const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const maxDrawBuffers = gl.getParameter(gl.MAX_DRAW_BUFFERS);
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const hasTimerQuery = Boolean(gl.getExtension('EXT_disjoint_timer_query_webgl2'));
  const hasHalfFloatRT = Boolean(gl.getExtension('EXT_color_buffer_float'));

  // Diagnostic-only WebGPU / DX12 probe (benchmark runs on WebGL2 for WDDM spillover accuracy)
  let webgpuStatus = 'Недоступний';
  if ('gpu' in navigator && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      webgpuStatus = adapter ? 'Підтримується (DX12 OK)' : 'Адаптер не знайдено';
    } catch {
      webgpuStatus = 'Обмежено браузером';
    }
  }

  // Battery / AC Power detection (critical for laptop 75W vs 50W tests!)
  let powerInfo = { supported: false, charging: null, level: null };
  if ('getBattery' in navigator && typeof navigator.getBattery === 'function') {
    try {
      const bat = await navigator.getBattery();
      powerInfo = {
        supported: true,
        charging: Boolean(bat.charging),
        level: Math.round(bat.level * 100)
      };
    } catch {
      // Ignored on browsers blocking Battery API
    }
  }

  const refreshHz = await measureRefreshRate();

  const capabilitiesOk =
    maxTexUnits >= 8 &&
    maxArrayLayers >= UNIT_LAYERS &&
    maxTexSize >= UNIT_TEX_SIZE &&
    maxDrawBuffers >= 3 &&
    hasHalfFloatRT;

  return {
    rendererStr,
    vendorStr,
    gpuClass,
    maxTexUnits,
    maxArrayLayers,
    maxTexSize,
    maxAniso,
    hasTimerQuery,
    hasHalfFloatRT,
    webgpuStatus,
    powerInfo,
    refreshHz,
    maxDrawBuffers,
    browser: detectBrowser(),
    cpuThreads: navigator.hardwareConcurrency || 0,
    capabilitiesOk,
    screenCss: `${window.screen.width}×${window.screen.height} @ DPR ${window.devicePixelRatio.toFixed(2)}`
  };
}

function measureRefreshRate() {
  return new Promise((resolve) => {
    const deltas = [];
    let last = 0;
    let count = 0;
    function step(ts) {
      if (last > 0) {
        const dt = ts - last;
        if (dt > 2 && dt < 100) deltas.push(dt);
      }
      last = ts;
      count++;
      if (count >= 26) {
        if (deltas.length < 5) {
          resolve(60);
          return;
        }
        deltas.sort((a, b) => a - b);
        const median = deltas[Math.floor(deltas.length / 2)];
        const rawHz = 1000 / median;
        // Snap to standard panel refresh rates
        const standards = [60, 75, 90, 120, 144, 165, 240, 300, 360];
        let best = Math.round(rawHz);
        for (const s of standards) {
          if (Math.abs(rawHz - s) < s * 0.06) {
            best = s;
            break;
          }
        }
        resolve(best);
      } else {
        requestAnimationFrame(step);
      }
    }
    requestAnimationFrame(step);
  });
}
