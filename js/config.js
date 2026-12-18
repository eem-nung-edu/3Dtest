/**
 * NovaBench 3D — Core Configuration & Phase Budgets
 * Designed for objective GPU comparison (RTX 3050 4GB 75W vs RTX 3050 6GB 50W)
 * Internal fixed resolution: 1920x1080 (independent of laptop screen DPI / size)
 */

export const BENCH_VERSION = '1.2.2';

export const RENDER_WIDTH = 1920;
export const RENDER_HEIGHT = 1080;
export const HALF_WIDTH = 960;
export const HALF_HEIGHT = 540;

// Shading / geometry workload presets calibrated against real GTX 1060 6GB @ 60W:
// - 'ultra' (default): ~26-34 ms (29-38 FPS) on GTX 1060 60W -> ~35-50 FPS on RTX 3050 50W/75W (zero 60Hz VSync cap!)
// - 'extreme': heavier POM/SSR/Volumetric for faster GPUs (RTX 3060/4060+)
export const LOAD_PRESETS = {
  ultra: {
    id: 'ultra',
    label: 'Ultra AAA 1080p (RTX 3050 / GTX 1060)',
    pomSteps: 8,
    volSteps: 24,
    ssaoSamples: 16,
    ssrSteps: 16,
    pcfTaps: 16
  },
  extreme: {
    id: 'extreme',
    label: 'Extreme AAA 1080p (RTX 3060 / 4060+)',
    pomSteps: 16,
    volSteps: 36,
    ssaoSamples: 24,
    ssrSteps: 28,
    pcfTaps: 16
  }
};

// Texture array pool parameters:
// 2048 x 2048 x RGBA8 (4 bytes) x 16 layers = 256 MB base
// With full mipmap chain (x 4/3) = 341.33 MB VRAM per pool
export const POOL_TEX_SIZE = 2048;
export const POOL_LAYERS = 16;
export const MAX_POOLS = 20; // 20 * 341.33 MB = 6827 MB (~6.67 GiB) textures + ~158 MB RT/geom ≈ 6.82 GiB (~7.0 GB) bench VRAM
export const BYTES_PER_POOL = Math.round(POOL_TEX_SIZE * POOL_TEX_SIZE * 4 * POOL_LAYERS * (4 / 3));
export const MB_PER_POOL = BYTES_PER_POOL / (1024 * 1024); // ~341.33 MiB
export const BASE_RT_MB = 158; // HDR RGBA16F + Depth + 3x 2048 CSM Depth + Half-Res SSAO/Vol/SSR + Bloom Pyramid + Geometry

// Time-sliced GPU baking to prevent Windows 2-second TDR driver resets
export const BAKE_LAYERS_PER_FRAME = 4;

// Frames discarded at the start of every phase so allocation / transitions never pollute 0.1% Low
export const SETTLE_FRAMES = 10;

// Shadow Cascade Map configuration (3 cascades x 2048x2048 DepthTexture)
export const CSM_SIZE = 2048;
export const CSM_SPLITS = [16, 52, 165]; // Far planes in world meters for cascades 0, 1, 2

// Max recorded frames pre-allocated in Float32Array (zero GC during benchmark)
export const MAX_PHASE_FRAMES = 12000;

// Two timing profiles for Nova Poshta (strictly within 10-minute total inspection budget)
// Phase order is strictly engineered:
//   P1 (1.5 GB) -> P2 (3.2 GB) -> P3 Thermal/TGP (2.9 GB, zero spillover so 75W & 50W pull 100% power!)
//   -> P4 AAA High (4.5 GB, 4GB spills / 6GB fits) -> P5 Next-Gen 7GB (6.8 GB, both spill; LAST in case of OOM!)
export const RUN_MODES = {
  full: {
    id: 'full',
    label: 'Повний тест (~4:00)',
    description: 'Усі 5 фаз: 1.5 → 3.2 ГБ + чистий Thermal 2.9 ГБ + 4.5 ГБ + екстремальний 6.8 ГБ (~7.8 ГБ із ОС).',
    phases: [
      {
        id: 'warmup',
        index: 0,
        name: 'Phase 0: Прогрів GPU & Шейдерів',
        shortName: 'Warmup',
        durationSec: 10,
        targetPools: 4,
        streaming: false,
        scored: false,
        desc: 'Вихід GPU у P0 Boost, компіляція GLSL3 програм, базове запікання 1.5 ГБ VRAM.'
      },
      {
        id: 'p1_core',
        index: 1,
        name: 'Phase 1: Core & Bus (1.5 ГБ)',
        shortName: 'P1 Core/Bus',
        durationSec: 35,
        targetPools: 4,
        streaming: false,
        scored: true,
        desc: 'Зона чистої потужності 75W та 128-bit шини (кіберспорт / легкі ігри).'
      },
      {
        id: 'p2_medium',
        index: 2,
        name: 'Phase 2: AAA Medium Edge (3.2 ГБ)',
        shortName: 'P2 AAA Med',
        durationSec: 35,
        targetPools: 9,
        streaming: false,
        scored: true,
        desc: 'Робочий набір на межі 4 ГБ (із Windows + браузером ≈ 4.1–4.2 ГБ).'
      },
      {
        id: 'p4_thermal',
        index: 3,
        name: 'Phase 3: Thermal & TGP Stress (2.9 ГБ)',
        shortName: 'P3 Thermal',
        durationSec: 55,
        targetPools: 8,
        streaming: false,
        scored: true,
        desc: 'Чистий прогрів 75W/50W БЕЗ свопу VRAM — чесна перевірка охолодження та тротлінгу.'
      },
      {
        id: 'p3_high',
        index: 4,
        name: 'Phase 4: AAA High + Stream (4.5 ГБ)',
        shortName: 'P4 AAA High',
        durationSec: 45,
        targetPools: 13,
        streaming: true,
        scored: true,
        desc: '4GB переповнюється (~5.5 ГБ із ОС), 6GB ще повністю поміщається у GDDR6!'
      },
      {
        id: 'p5_ultra7g',
        index: 5,
        name: 'Phase 5: Next-Gen 7GB Overbudget (6.8 ГБ)',
        shortName: 'P5 Ultra 7GB',
        durationSec: 45,
        targetPools: 20,
        streaming: true,
        scored: true,
        desc: 'Ігри класу 8 ГБ (~7.8 ГБ із ОС): перевантажує ОБИДВІ карти — порівнює глибину деградації 4GB vs 6GB!'
      }
    ]
  },
  express: {
    id: 'express',
    label: 'Швидкий тест (~2:10)',
    description: 'Прискорені фази зі збереженням чистого Thermal та всіх VRAM-сходинок до 6.8 ГБ.',
    phases: [
      {
        id: 'warmup',
        index: 0,
        name: 'Phase 0: Прогрів GPU & Шейдерів',
        shortName: 'Warmup',
        durationSec: 6,
        targetPools: 4,
        streaming: false,
        scored: false,
        desc: 'Швидкий вихід GPU у P0 Boost та компіляція шейдерів.'
      },
      {
        id: 'p1_core',
        index: 1,
        name: 'Phase 1: Core & Bus (1.5 ГБ)',
        shortName: 'P1 Core/Bus',
        durationSec: 20,
        targetPools: 4,
        streaming: false,
        scored: true,
        desc: 'Зона чистої потужності 75W та 128-bit шини.'
      },
      {
        id: 'p2_medium',
        index: 2,
        name: 'Phase 2: AAA Medium Edge (3.2 ГБ)',
        shortName: 'P2 AAA Med',
        durationSec: 20,
        targetPools: 9,
        streaming: false,
        scored: true,
        desc: 'На межі буфера 4 ГБ.'
      },
      {
        id: 'p4_thermal',
        index: 3,
        name: 'Phase 3: Thermal Stress (2.9 ГБ)',
        shortName: 'P3 Thermal',
        durationSec: 25,
        targetPools: 8,
        streaming: false,
        scored: true,
        desc: 'Чистий прогрів 75W/50W без переповнення пам\'яті.'
      },
      {
        id: 'p3_high',
        index: 4,
        name: 'Phase 4: AAA High + Stream (4.5 ГБ)',
        shortName: 'P4 AAA High',
        durationSec: 25,
        targetPools: 13,
        streaming: true,
        scored: true,
        desc: '4GB свопить через PCIe, 6GB тримає у GDDR6.'
      },
      {
        id: 'p5_ultra7g',
        index: 5,
        name: 'Phase 5: Next-Gen 7GB Overbudget (6.8 ГБ)',
        shortName: 'P5 Ultra 7GB',
        durationSec: 25,
        targetPools: 20,
        streaming: true,
        scored: true,
        desc: 'Екстремальний 7GB-тест (~7.8 ГБ із ОС) для обох карт.'
      }
    ]
  }
};

export function estimateBenchVramMB(poolCount) {
  return Math.round(BASE_RT_MB + poolCount * MB_PER_POOL);
}
