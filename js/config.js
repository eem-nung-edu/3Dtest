/**
 * NovaBench 3D — Core Configuration & Phase Budgets (v2)
 * Goal: honest ~3-minute comparison of real gaming performance of two laptops
 * (RTX 3050 4GB 128-bit 75W vs RTX 3050 6GB 96-bit 50W). Thermal / artifact checks
 * are done separately (FurMark / OCCT), so no long thermal phase here.
 * Internal fixed resolution: 1920x1080 (independent of laptop screen DPI / size).
 */

export const BENCH_VERSION = '2.1.0';
export const COMPARE_PREFIX = 'NB2:';

export const RENDER_WIDTH = 1920;
export const RENDER_HEIGHT = 1080;
export const HALF_WIDTH = 960;
export const HALF_HEIGHT = 540;

// Shading workload presets. Both laptops MUST use the same preset (compare warns otherwise).
// v2.1: load moved from geometry to pixels (game-like). Shader loop limits:
// pomSteps <= 16, lights <= 32, volSteps <= 36, ssaoSamples <= 24, ssrSteps <= 28.
export const LOAD_PRESETS = {
  ultra: {
    id: 'ultra',
    label: 'Ultra AAA 1080p (RTX 3050 / GTX 1060)',
    pomSteps: 12,
    lights: 24,
    volSteps: 32,
    ssaoSamples: 16,
    ssrSteps: 24
  },
  extreme: {
    id: 'extreme',
    label: 'Extreme AAA 1080p (RTX 3060 / 4060+)',
    pomSteps: 16,
    lights: 32,
    volSteps: 36,
    ssaoSamples: 24,
    ssrSteps: 28
  }
};

// Texture pools: 2048 x 2048 x R8 (1 byte/texel — the same bytes per texel as BC7/BC5/BC4
// textures in real games) x 32 layers, full mip chain (x 4/3) = 170.67 MiB per pool.
// Baked on the GPU (no multi-GB CPU upload / RAM staging copies).
export const POOL_TEX_SIZE = 2048;
export const POOL_LAYERS = 32;
export const POOL_BYTES_PER_TEXEL = 1;
export const MAX_POOLS = 40; // = number of scene sectors (one draw per sector per pass)
export const BYTES_PER_POOL = Math.round(POOL_TEX_SIZE * POOL_TEX_SIZE * POOL_BYTES_PER_TEXEL * POOL_LAYERS * (4 / 3));
export const MB_PER_POOL = BYTES_PER_POOL / (1024 * 1024); // ~170.67 MiB
// HDR RGBA16F + depth (25 MB), 3x 2048 CSM depth + unused RGBA8 colour (101 MB), full-res
// SSAO RG16F x3 (25 MB), full-res SSR (17 MB), half-res vol (4 MB), TAA x2 (33 MB), bloom
// pyramid (11 MB), LDR target (8 MB), canvas buffers (17 MB), geometry (~10 MB) ≈ 240 MiB
export const BASE_RT_MB = 240;

// Time-sliced GPU baking (keeps every rAF slice far below the Windows 2 s TDR limit)
export const BAKE_LAYERS_PER_FRAME = 16;

// Shadow Cascade Map configuration (3 cascades x 2048x2048 DepthTexture)
export const CSM_SIZE = 2048;
export const CSM_SPLITS = [16, 52, 165];

// Max recorded frames per phase (pre-allocated Float32Array, zero GC during the run)
export const MAX_PHASE_FRAMES = 20000;

// Hitch ("фриз") = wall frame longer than max(HITCH_MIN_MS, HITCH_MEDIAN_MULT x median GPU frame).
// 60 ms > 3 VSync intervals even at 60 Hz, so VSync quantization alone never counts as a hitch.
export const HITCH_MIN_MS = 60;
export const HITCH_MEDIAN_MULT = 3;

// Differences below this are reported as a tie (run-to-run noise of laptops is ~2-4%)
export const TIE_THRESHOLD_PCT = 5;

// Hot/cold working set: in "game" phases only `hotPools` pools are referenced per frame;
// every POOL_ROTATE_SEC one pool leaves the hot set and a cold one enters (camera turns /
// new area) — exactly the moment when a card without enough VRAM pages over PCIe.
export const POOL_ROTATE_SEC = 1.5;

// Game-like CPU load (laptops share power/cooling between CPU and GPU — Dynamic Boost)
export const CPU_LOAD_WORKERS = 4;
export const CPU_LOAD_BUSY_MS = 10;

// Phase plans. `pools` = total allocated pools, `hotPools` = pools referenced per frame.
// Sizes (bench only; Chrome itself adds ~0.2-0.4 GB on the dGPU):
//   12 pools = 2.23 GB, 18 = 3.23 GB, 28 = 4.90 GB (hot 22 = 3.90 GB),
//   38 = 6.57 GB (hot 30 = 5.23 GB)
export const RUN_MODES = {
  full: {
    id: 'full',
    label: 'Повний тест (~3:20)',
    description: 'Прогрів + 2.2 ГБ + 3.2 ГБ + гра ~5 ГБ + гра ~6.5 ГБ + повтор 2.2 ГБ (стабільність).',
    phases: [
      {
        id: 'warmup',
        index: 0,
        name: 'Фаза 0: Прогрів GPU та шейдерів',
        shortName: 'Прогрів',
        durationSec: 12,
        settleSec: 0,
        pools: 12,
        hotPools: 12,
        scored: false,
        desc: 'Вихід GPU на робочі частоти, компіляція шейдерів, запікання 2.2 ГБ текстур.'
      },
      {
        id: 'p1_base',
        index: 1,
        name: 'Фаза 1: Базова продуктивність (2.2 ГБ)',
        shortName: 'P1 База 2.2 ГБ',
        durationSec: 40,
        settleSec: 2,
        pools: 12,
        hotPools: 12,
        scored: true,
        desc: 'Гра, що вільно влазить у 4 ГБ: чиста швидкість GPU, шини та ліміту потужності.'
      },
      {
        id: 'p2_edge',
        index: 2,
        name: 'Фаза 2: Межа 4 ГБ (3.2 ГБ)',
        shortName: 'P2 Межа 3.2 ГБ',
        durationSec: 30,
        settleSec: 2,
        pools: 18,
        hotPools: 18,
        scored: true,
        desc: 'Робочий набір впритул до 4 ГБ разом із браузером.'
      },
      {
        id: 'p3_game5',
        index: 3,
        name: 'Фаза 3: Гра ~5 ГБ (кадр ~3.9 ГБ)',
        shortName: 'P3 Гра 5 ГБ',
        durationSec: 45,
        settleSec: 3,
        pools: 28,
        hotPools: 22,
        scored: true,
        desc: 'Сучасна гра середніх налаштувань: 4.9 ГБ текстур, у кадрі ~3.9 ГБ, кожні 1.5 с підвантаження нової зони.'
      },
      {
        id: 'p4_game7',
        index: 4,
        name: 'Фаза 4: Гра ~6.5 ГБ (кадр ~5.2 ГБ)',
        shortName: 'P4 Гра 6.5 ГБ',
        durationSec: 30,
        settleSec: 3,
        pools: 38,
        hotPools: 30,
        scored: true,
        desc: 'Важка гра 2024+ (клас 8 ГБ): переповнює обидві карти, показує глибину деградації.'
      },
      {
        id: 'p5_repeat',
        index: 5,
        name: 'Фаза 5: Повтор бази (стабільність)',
        shortName: 'P5 Повтор 2.2 ГБ',
        durationSec: 25,
        settleSec: 3,
        pools: 12,
        hotPools: 12,
        scored: true,
        desc: 'Та сама сцена, що у Фазі 1: чи не просіла швидкість від нагріву / ліміту потужності.'
      }
    ]
  },
  express: {
    id: 'express',
    label: 'Швидкий тест (~2:00)',
    description: 'Прогрів + 2.2 ГБ + 3.2 ГБ + гра ~5 ГБ + повтор (без фази 6.5 ГБ).',
    phases: [
      {
        id: 'warmup',
        index: 0,
        name: 'Фаза 0: Прогрів GPU та шейдерів',
        shortName: 'Прогрів',
        durationSec: 8,
        settleSec: 0,
        pools: 12,
        hotPools: 12,
        scored: false,
        desc: 'Вихід GPU на робочі частоти та компіляція шейдерів.'
      },
      {
        id: 'p1_base',
        index: 1,
        name: 'Фаза 1: Базова продуктивність (2.2 ГБ)',
        shortName: 'P1 База 2.2 ГБ',
        durationSec: 25,
        settleSec: 2,
        pools: 12,
        hotPools: 12,
        scored: true,
        desc: 'Гра, що вільно влазить у 4 ГБ.'
      },
      {
        id: 'p2_edge',
        index: 2,
        name: 'Фаза 2: Межа 4 ГБ (3.2 ГБ)',
        shortName: 'P2 Межа 3.2 ГБ',
        durationSec: 20,
        settleSec: 2,
        pools: 18,
        hotPools: 18,
        scored: true,
        desc: 'Робочий набір впритул до 4 ГБ.'
      },
      {
        id: 'p3_game5',
        index: 3,
        name: 'Фаза 3: Гра ~5 ГБ (кадр ~3.9 ГБ)',
        shortName: 'P3 Гра 5 ГБ',
        durationSec: 30,
        settleSec: 3,
        pools: 28,
        hotPools: 22,
        scored: true,
        desc: '4.9 ГБ текстур, у кадрі ~3.9 ГБ, підвантаження нової зони кожні 1.5 с.'
      },
      {
        id: 'p5_repeat',
        index: 5,
        name: 'Фаза 5: Повтор бази (стабільність)',
        shortName: 'P5 Повтор 2.2 ГБ',
        durationSec: 15,
        settleSec: 2.5,
        pools: 12,
        hotPools: 12,
        scored: true,
        desc: 'Та сама сцена, що у Фазі 1, наприкінці тесту.'
      }
    ]
  }
};

export function estimateBenchVramMB(poolCount) {
  return Math.round(BASE_RT_MB + poolCount * MB_PER_POOL);
}
