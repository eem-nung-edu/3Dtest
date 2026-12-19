/**
 * NovaBench 3D — Core Configuration & Phase Plan (v3)
 * Goal: honest ~2.5-minute comparison of real gaming performance of two laptops
 * (RTX 3050 4GB 128-bit 75W vs RTX 3050 6GB 96-bit 50W). Thermal / artifact checks
 * are done separately (FurMark / OCCT).
 *
 * v3 methodology:
 *  - Offscreen rendering, K frames per display refresh: VSync can never idle the GPU, so a
 *    power-limited card is measured at its power limit (like 3DMark / GFXBench Offscreen).
 *  - Deferred renderer with a fat G-buffer (MRT) -> memory-bandwidth share like UE4/UE5 games.
 *  - VRAM ladder: per-frame working set grows 2.5 -> 6.0 GB in steps; the step where the
 *    smoothness collapses = effective VRAM available to a game ("knee").
 *  - Texture streaming in 42.7 MB units at 128 MB/s (open-world traversal), not 170 MB jumps.
 * Internal fixed resolution: 1920x1080 (independent of laptop screen DPI / size).
 */

export const BENCH_VERSION = '3.3.1';
export const COMPARE_PREFIX = 'NB3:';

export const RENDER_WIDTH = 1920;
export const RENDER_HEIGHT = 1080;
export const HALF_WIDTH = 960;
export const HALF_HEIGHT = 540;
// Upscaling mode (DLSS / FSR 2 "Quality": 66.7% per axis -> 1280x720 rendered, 1080p output)
export const DLSS_WIDTH = 1280;
export const DLSS_HEIGHT = 720;

// Shading workload presets. Both laptops MUST use the same preset (compare warns otherwise).
// Shader loop limits: pomSteps <= 16, lights <= 64, volSteps <= 128, ssaoSamples <= 32,
// ssrSteps <= 64, mbSamples <= 16, giRays <= 16, giSteps <= 12.
// Calibration (v3.1): "game" targets 50-60 FPS on RTX 3050 Laptop 75 W at 1080p (YouTube
// reviews of modern AAA games at High without DLSS); v3.0 ran 128 FPS (7.8 ms), v3.1 69 FPS
// (14.4 ms) — v3.2 adds ~2-3 ms (SSAO 32, SSR 64, volumetrics 96, light range 40 m).
export const LOAD_PRESETS = {
  game: {
    id: 'game',
    label: 'Ігровий 1080p без DLSS (рівень сучасних AAA, RTX 3050 75 Вт ≈ 50–60 FPS)',
    pomSteps: 16,
    lights: 64,
    volSteps: 96,
    ssaoSamples: 32,
    ssrSteps: 64,
    mbSamples: 12,
    giRays: 12,
    giSteps: 8
  },
  extreme: {
    id: 'extreme',
    label: 'Extreme 1080p (RTX 3060 / 4060+)',
    pomSteps: 16,
    lights: 64,
    volSteps: 128,
    ssaoSamples: 32,
    ssrSteps: 64,
    mbSamples: 16,
    giRays: 16,
    giSteps: 12
  }
};
export const DEFAULT_PRESET = 'game';

// Texture units: 2048 x 2048 x R8 (1 byte/texel = BC7/BC5 bytes per texel) x 8 layers,
// full mip chain (x 4/3) = 42.67 MiB (~2 game materials). Baked on the GPU.
export const UNIT_TEX_SIZE = 2048;
export const UNIT_LAYERS = 8;
export const UNIT_BYTES = Math.round(UNIT_TEX_SIZE * UNIT_TEX_SIZE * UNIT_LAYERS * (4 / 3));
export const UNIT_MB = UNIT_BYTES / (1024 * 1024);

// Scene materials: SECTORS materials x TEX_PER_MATERIAL texture arrays (albedo/height,
// detail, ORM, macro) = MATERIAL_SLOTS texture bindings per frame (>= hot units of 6 GB).
export const SECTORS = 64;
export const TEX_PER_MATERIAL = 4;
export const MATERIAL_SLOTS = SECTORS * TEX_PER_MATERIAL;

// G-buffer (8+8+8 B/px + depth) 33 MB, HDR 17, SSAO 25, SSR 17, vol 4, TAA 33, motion blur 17,
// bloom 11, LDR + present 17, 3x CSM depth + R8 colour 60, SSGI 4, canvas ~16, geometry ~30
// ≈ 300 MiB
export const BASE_RT_MB = 300;

// Streaming: cold reserve (recently used, not referenced now) + streaming rate
export const COLD_RESERVE_MB = 512;
export const COLD_RESERVE_UNITS = Math.round(COLD_RESERVE_MB / UNIT_MB);
export const STREAM_MB_PER_SEC = 128;

// Time-sliced GPU baking (every rAF slice far below the Windows 2 s TDR limit)
export const BAKE_LAYERS_PER_FRAME = 32;

// Shadow Cascade Map configuration (3 cascades x 2048x2048 DepthTexture)
export const CSM_SIZE = 2048;
export const CSM_SPLITS = [14, 46, 150];

// Camera: one loop of the corridor path (fixed speed, ~2.9 m/s) — every phase starts at the
// same path position, so equal-length windows render identical frames.
export const PATH_LOOP_SEC = 40;

// Offscreen frames per display refresh (adapted during warm-up until the GPU is >= 95% busy)
export const MAX_FRAMES_PER_RAF = 8;
export const TARGET_GPU_BUSY = 0.95;
export const PROFILE_EVERY = 16;

// Pre-allocated per-phase buffers (zero GC during the run)
export const MAX_PHASE_FRAMES = 40000;
export const MAX_PHASE_RAFS = 20000;

// Stutter = frame > STUTTER_FACTOR x moving average of the previous STUTTER_WINDOW frames
// (CapFrameX default 2.5x) and at least STUTTER_MIN_EXTRA_MS above it.
export const STUTTER_FACTOR = 2.5;
export const STUTTER_WINDOW = 32;
export const STUTTER_MIN_EXTRA_MS = 5;
// Stall = display refresh gap > max(STALL_MIN_MS, 4 x median) (driver / paging outside GPU timer)
export const STALL_MIN_MS = 100;
// "Time spent beyond X ms" (The Tech Report) threshold
export const BEYOND_MS = 33.3;

// Differences below this are reported as a tie (run-to-run noise of laptops is ~2-4%)
export const TIE_THRESHOLD_PCT = 5;
export const KNEE_TIE_GB = 0.5;

// Knee: a ladder step is "smooth" while score >= KNEE_SCORE_RATIO x first step, 1% Low (time)
// >= KNEE_LOW_RATIO x first step and stutter time < KNEE_STUTTER_PCT.
export const KNEE_SCORE_RATIO = 0.85;
export const KNEE_LOW_RATIO = 0.7;
export const KNEE_STUTTER_PCT = 1.0;
// "Modern game" score = mean of these ladder steps (present in both run modes)
export const MODERN_STEPS_GB = [4.5, 5.5];
// Static-level phase (no streaming) uses the same working set as this ladder step
export const STATIC_GB = 4.5;
// A degraded step counts as "temporary" stutter when its second half recovers to this share
// of the reference 1% Low (by time)
export const RECOVER_RATIO = 0.85;

// Game-like CPU load (laptops share power/cooling between CPU and GPU — Dynamic Boost)
export const CPU_LOAD_WORKERS = 4;
export const CPU_LOAD_BUSY_MS = 10;

/** Texture units for a per-frame working set of `gb` GiB (render targets included). */
export function unitsForWorkingSetGB(gb) {
  return Math.max(1, Math.min(MATERIAL_SLOTS, Math.round((gb * 1024 - BASE_RT_MB) / UNIT_MB)));
}

export function workingSetMB(units) {
  return Math.round(BASE_RT_MB + units * UNIT_MB);
}

function buildPhases({ warmupSec, baseSec, baseSettle, repeatSettle, steps, stepSettle, stepSec, staticSec }) {
  // Upscaling phase measures exactly the first half of the base window (same path frames)
  const dlssSec = baseSec / 2;
  const list = [
    {
      id: 'warmup',
      kind: 'warmup',
      name: 'Прогрів GPU, шейдерів і калібрування',
      shortName: 'Прогрів',
      settleSec: 0,
      measureSec: warmupSec,
      hotGB: 2.0,
      scored: false,
      desc: 'Вихід GPU на робочі частоти, компіляція шейдерів, підбір кадрів на оновлення екрана (GPU ≥ 95%).'
    },
    {
      id: 'p1_base',
      kind: 'base',
      name: 'Швидкість GPU (кадр 2.0 ГБ)',
      shortName: 'База 2.0 ГБ',
      settleSec: baseSettle,
      measureSec: baseSec,
      hotGB: 2.0,
      scored: true,
      desc: 'Гра, що вільно влазить у будь-яку з карт: чиста швидкість GPU, шини пам\'яті та ліміту потужності.'
    },
    {
      id: 'p1_dlss',
      kind: 'dlss',
      render: 'dlss',
      name: 'Як з DLSS Quality: рендер 720p → апскейл 1080p (кадр 2.0 ГБ)',
      shortName: 'DLSS Quality',
      settleSec: baseSettle,
      measureSec: dlssSec,
      hotGB: 2.0,
      scored: true,
      desc: 'Як грають на RTX 3050 насправді: 1280×720 + часовий апскейл до 1080p і різкість. Ті самі кадри, що в першій половині бази.'
    }
  ];
  for (const gb of steps) {
    list.push({
      id: `s${Math.round(gb * 10)}`,
      kind: 'step',
      name: `Драбина VRAM: кадр ${gb.toFixed(1)} ГБ`,
      shortName: `${gb.toFixed(1)} ГБ`,
      settleSec: stepSettle,
      measureSec: stepSec,
      hotGB: gb,
      scored: true,
      desc: `Робочий набір кадру ${gb.toFixed(1)} ГБ + підвантаження ${STREAM_MB_PER_SEC} МБ/с. Де плавність обвалиться — там закінчується відеопам'ять.`
    });
  }
  // Same working set as the ladder step STATIC_GB, but without streaming (a level that does not
  // change after loading): answers "are the stutters only texture loading, or permanent?"
  list.push({
    id: `st${Math.round(STATIC_GB * 10)}`,
    kind: 'static',
    stream: false,
    name: `Статичний рівень: кадр ${STATIC_GB.toFixed(1)} ГБ без підвантаження`,
    shortName: `${STATIC_GB.toFixed(1)} ГБ статич.`,
    settleSec: 3,
    measureSec: staticSec,
    hotGB: STATIC_GB,
    scored: true,
    desc: `Ті самі ${STATIC_GB.toFixed(1)} ГБ, але текстури не змінюються (рівень уже завантажено): фризи зникають чи лишаються?`
  });
  list.push({
    id: 'p5_repeat',
    kind: 'repeat',
    name: 'Повтор бази (стабільність)',
    shortName: 'Повтор 2.0 ГБ',
    settleSec: repeatSettle,
    measureSec: baseSec,
    hotGB: 2.0,
    scored: true,
    desc: 'Ті самі кадри, що в базі: чи не просіла швидкість від нагріву / ліміту потужності.'
  });
  list.forEach((p, i) => {
    p.index = i;
  });
  return list;
}

export const RUN_MODES = {
  full: {
    id: 'full',
    label: 'Повний тест (~3:00)',
    description: 'Прогрів + база + DLSS Quality + драбина VRAM 2.5 → 6.0 ГБ (крок 0.5) + статичний рівень 4.5 ГБ + повтор бази.',
    phases: buildPhases({
      warmupSec: 12,
      baseSec: 24,
      baseSettle: 2,
      repeatSettle: 8, // textures paged out during the ladder return to VRAM first
      steps: [2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0],
      stepSettle: 2,
      stepSec: 8,
      staticSec: 9
    })
  },
  express: {
    id: 'express',
    label: 'Швидкий тест (~1:55)',
    description: 'Прогрів + база + DLSS Quality + драбина 2.5 / 3.5 / 4.5 / 5.5 ГБ + статичний рівень 4.5 ГБ + повтор бази.',
    phases: buildPhases({
      warmupSec: 8,
      baseSec: 16,
      baseSettle: 2,
      repeatSettle: 6,
      steps: [2.5, 3.5, 4.5, 5.5],
      stepSettle: 2,
      stepSec: 7,
      staticSec: 8
    })
  }
};
