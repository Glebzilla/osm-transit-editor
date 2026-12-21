export type Season = 'winter' | 'spring' | 'summer' | 'autumn';

/** Сезон по местной дате: зима — декабрь–февраль, весна — март–май, лето — июнь–август, осень — сентябрь–ноябрь. */
export function getSeason(date = new Date()): Season {
  const month = date.getMonth();
  if (month === 11 || month === 0 || month === 1) return 'winter';
  if (month >= 2 && month <= 4) return 'spring';
  if (month >= 5 && month <= 7) return 'summer';
  return 'autumn';
}

export const CURRENT_SEASON: Season = getSeason();
