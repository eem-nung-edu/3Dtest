/**
 * NovaBench 3D — buyer-language verdict: which TEXTURE quality of popular games fits into the
 * measured effective VRAM (video memory is mostly textures; frame rate is the separate speed
 * score). Values = card VRAM (GB) needed at 1080p for Low / Medium / High textures, approximate:
 *   low    ≈ VRAM of the publisher's minimum-spec card,
 *   high   ≈ VRAM of the recommended (1080p High) card — for modern AAA mostly 8 GB,
 *   medium ≈ in between, cross-checked with public VRAM tests (TechPowerUp, Hardware Unboxed).
 * As of 2025; patches change these numbers — update this table from time to time.
 *
 * Mapping: the benchmark's knee is the per-frame working set that still runs smoothly. A card
 * keeps ~0.5 GB for Windows/browser/driver, so "card equivalent" = knee + 0.5 GB
 * (a 4 GB RTX 3050 measures ≈ 3.5 -> equivalent 4 GB).
 */

export const GAMES_UPDATED = '2025';
export const CARD_OVERHEAD_GB = 0.5;

export const GAMES = [
  { name: 'Counter-Strike 2', low: 2, medium: 3, high: 4 },
  { name: 'GTA V', low: 2, medium: 3, high: 4 },
  { name: 'Fortnite (DX12)', low: 2, medium: 4, high: 6 },
  { name: 'Red Dead Redemption 2', low: 2, medium: 4, high: 6 },
  { name: 'Elden Ring', low: 3, medium: 4, high: 8 },
  { name: 'Forza Horizon 5', low: 4, medium: 6, high: 8 },
  { name: "Baldur's Gate 3", low: 4, medium: 6, high: 8 },
  { name: 'Cyberpunk 2077 (2.x)', low: 4, medium: 6, high: 8 },
  { name: 'Call of Duty: Black Ops 6 / Warzone', low: 4, medium: 6, high: 8 },
  { name: 'Black Myth: Wukong', low: 4, medium: 6, high: 8 },
  { name: 'Hogwarts Legacy', low: 4, medium: 6, high: 8 },
  { name: 'The Last of Us Part I', low: 4, medium: 6, high: 8 },
  { name: 'Starfield', low: 6, medium: 8, high: 10 },
  { name: 'S.T.A.L.K.E.R. 2', low: 6, medium: 8, high: 10 },
  { name: 'Alan Wake 2', low: 6, medium: 8, high: 10 },
  { name: 'Indiana Jones and the Great Circle', low: 8, medium: 10, high: 12 }
];

const TIERS = [
  ['high', 'High', 'ok'],
  ['medium', 'Medium', 'warn'],
  ['low', 'Low', 'danger']
];

/** Card-size equivalent (GB) from the measured knee; null = unknown. */
export function cardEquivalentGB(kneeGB, kneeAll, firstStepGB) {
  if (kneeGB != null) return kneeGB + CARD_OVERHEAD_GB;
  if (kneeAll === false && firstStepGB != null) return firstStepGB; // failed already at the first step
  return null;
}

/**
 * Best texture quality that fits: { level: 'ok' | 'warn' | 'danger' | '', text }.
 * `atLeast` = every ladder step was smooth (the real capacity may be higher than cardGB).
 */
export function gameVerdict(cardGB, atLeast, game) {
  if (cardGB == null) return { level: '', text: 'н/д' };
  for (const [key, label, level] of TIERS) {
    if (game[key] <= cardGB) {
      if (key === 'high') return { level, text: 'High — плавно' };
      return atLeast
        ? { level, text: `${label} або вище (тест не дійшов до межі VRAM)` }
        : { level, text: `${label} (на вищих — фризи / розмиті текстури)` };
    }
  }
  if (atLeast) return { level: 'warn', text: `не визначено (тест плавний до ${cardGB.toFixed(1)} ГБ)` };
  return { level: 'danger', text: 'бракує навіть на Low' };
}

/** "2 / 4 / 6" (Low / Medium / High, GB) */
export function needText(game) {
  return `${game.low} / ${game.medium} / ${game.high}`;
}
