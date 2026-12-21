export type Season = 'winter' | 'spring' | 'summer' | 'autumn';

/** Сезон по местной дате: зима — декабрь–февраль, весна — март–май, лето — июнь–август, осень — сентябрь–ноябрь (северное полушарие). */
export function getSeason(date = new Date()): Season {
  const month = date.getMonth();
  if (month === 11 || month === 0 || month === 1) return 'winter';
  if (month >= 2 && month <= 4) return 'spring';
  if (month >= 5 && month <= 7) return 'summer';
  return 'autumn';
}

/** Широта тропиков (≈23.44°): между ними сезонной смены климата нет. */
export const TROPIC_LATITUDE = 23.44;

/**
 * Сезон с учётом широты:
 *  - тропики (|широта| ≤ 23.44°): сезонной смены нет — круглый год «летний» вечнозелёный вид;
 *  - северное полушарие: обычные сезоны по месяцу;
 *  - южное полушарие (широта < 0): зима ↔ лето, весна ↔ осень.
 */
export function seasonForLatitude(lat: number, date = new Date()): Season {
  if (!Number.isFinite(lat)) return getSeason(date);
  if (Math.abs(lat) <= TROPIC_LATITUDE) return 'summer';
  const base = getSeason(date);
  if (lat > 0) return base;
  if (base === 'winter') return 'summer';
  if (base === 'summer') return 'winter';
  if (base === 'spring') return 'autumn';
  return 'spring';
}

/** Текущий сезон для карты (обновляется по широте видимой области). */
export let CURRENT_SEASON: Season = getSeason();

/** Пересчитать текущий сезон по широте центра карты (северное/южное полушарие). */
export function setSeasonForLatitude(lat: number, date = new Date()): Season {
  CURRENT_SEASON = seasonForLatitude(lat, date);
  return CURRENT_SEASON;
}
