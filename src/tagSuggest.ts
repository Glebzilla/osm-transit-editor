/** Подсказки ключей и значений OSM-тегов для полей «ключ — значение». */

export const TAG_KEY_SUGGESTIONS: string[] = [
  // Остановки / платформы / точки
  'public_transport', 'railway', 'highway', 'bus', 'tram', 'trolleybus', 'train', 'subway', 'ferry', 'share_taxi',
  'name', 'name:ru', 'name:en', 'name:tt', 'official_name', 'alt_name', 'short_name', 'int_name',
  'ref', 'local_ref', 'route_ref', 'network', 'operator', 'zone',
  'shelter', 'bench', 'bin', 'lit', 'tactile_paving', 'wheelchair', 'covered', 'seats',
  'departures_board', 'departure_board', 'passenger_information_display',
  'layer', 'area', 'amenity', 'description', 'note', 'check_date', 'survey:date', 'colour', 'level', 'indoor',
  'access', 'opening_hours', 'payment:cash', 'payment:cards', 'payment:contactless', 'payment:nfc', 'payment:sbp',
  'payment:visa', 'payment:mastercard', 'payment:mir', 'payment:*',
  'crossing', 'crossing:signals', 'crossing:markings', 'traffic_calming', 'traffic_signals', 'direction',
  'start_date', 'source', 'image', 'wikidata', 'wikipedia', 'website', 'phone', 'contact:phone', 'contact:website',
  'brand', 'fixme',
  // Маршруты / мастера
  'type', 'route', 'route_master', 'from', 'to', 'public_transport:version', 'service', 'interval',
  'colour:route_bulb', 'colour:route_bulb:source', 'air_conditioning', 'bicycle', 'blind', 'deaf', 'fee',
  'tram_class:length', 'charge:all-in-one', 'charge:cards', 'charge:sbp', 'charge:troika', 'charge:troika_qr',
  'fine:ticketless', 'payment:maestro', 'payment:podorozhnik', 'payment:social_cards', 'payment:strelka',
];

const YN = ['yes', 'no'];
const BOOL_KEYS = new Set([
  'bus', 'tram', 'trolleybus', 'train', 'subway', 'ferry', 'share_taxi', 'shelter', 'bench', 'bin', 'lit',
  'covered', 'indoor', 'area', 'fee', 'air_conditioning', 'bicycle', 'blind', 'deaf', 'passenger_information_display',
]);

export const TAG_VALUE_SUGGESTIONS: Record<string, string[]> = {
  public_transport: ['platform', 'stop_position', 'station', 'stop_area'],
  railway: ['platform', 'tram_stop', 'halt', 'station', 'tram', 'rail', 'light_rail', 'subway', 'narrow_gauge', 'stop', 'level_crossing'],
  highway: ['bus_stop', 'platform', 'stop', 'crossing', 'traffic_signals', 'give_way', 'street_lamp', 'elevator'],
  route: ['bus', 'trolleybus', 'tram', 'light_rail', 'train', 'subway', 'rail', 'ferry', 'share_taxi', 'bicycle', 'foot', 'hiking', 'horse', 'ski', 'snowmobile'],
  route_master: ['bus', 'trolleybus', 'tram', 'train', 'subway', 'ferry'],
  type: ['route', 'route_master', 'public_transport'],
  'public_transport:version': ['1', '2'],
  service: ['urban', 'night', 'express', 'school', 'peak', 'weekend', 'rail_replacement'],
  tactile_paving: ['yes', 'no', 'partial', 'incorrect', 'contrasted', 'primitive'],
  wheelchair: ['yes', 'no', 'limited'],
  departures_board: ['realtime', 'delay', 'timetable', 'no', 'yes'],
  departure_board: ['yes', 'no', 'realtime', 'timetable'],
  wheelchair_access: ['yes', 'no'],
  access: ['yes', 'no', 'public', 'private', 'permissive', 'customers'],
  crossing: ['unmarked', 'marked', 'traffic_signals', 'zebra', 'raised', 'informal', 'no'],
  'crossing:signals': ['yes', 'no'],
  'crossing:markings': ['yes', 'no', 'zebra', 'dashes', 'dots', 'ladder', 'solid', 'surface', 'raised'],
  traffic_calming: ['bump', 'table', 'hump', 'rumble_strip', 'chicane', 'choker', 'island', 'cushion'],
  direction: ['forward', 'backward', 'both'],
  'traffic_signals:direction': ['forward', 'backward', 'both'],
  indoor: ['yes', 'no', 'room', 'area', 'corridor'],
  area: ['yes', 'no'],
  level: ['0', '1', '-1', '2', '3', '-2'],
  layer: ['0', '1', '-1', '2', '-2'],
  opening_hours: ['24/7'],
  colour: ['#ffffff', '#000000', '#ff0000', '#00aa00', '#0000ff', '#ffcc00'],
  fee: ['yes', 'no'],
  interval: ['5', '10', '15', '20', '30', '60'],
  shelter: ['yes', 'no', 'roof'],
  lit: ['yes', 'no', '24/7', 'automatic'],
  covered: ['yes', 'no'],
  bench: ['yes', 'no'],
  bin: ['yes', 'no'],
  seats: ['1', '2', '3', '4', '5', '6', '8', '10'],
};

/** Дополнительные значения по шаблону ключа. */
function patternValues(key: string): string[] {
  if (BOOL_KEYS.has(key)) return YN;
  if (/^(payment|charge|fine):/.test(key)) return YN;
  if (/^name:/.test(key)) return [];
  if (/^access:/.test(key)) return YN;
  if (/^tactile_paving:/.test(key)) return YN;
  return [];
}

function sortSuggestions(items: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
  }
  if (!q) return unique;
  const starts: string[] = [];
  const contains: string[] = [];
  for (const item of unique) {
    const low = item.toLowerCase();
    if (low.startsWith(q)) starts.push(item);
    else if (low.includes(q)) contains.push(item);
  }
  return [...starts, ...contains];
}

export function suggestTagKeys(query: string, extra: string[] = [], limit = 14): string[] {
  return sortSuggestions([...extra, ...TAG_KEY_SUGGESTIONS], query).slice(0, limit);
}

export function suggestTagValues(keyRaw: string, query: string, extra: string[] = [], limit = 14): string[] {
  const key = keyRaw.trim().toLowerCase();
  if (!key) return [];
  const exact = TAG_VALUE_SUGGESTIONS[key] ?? [];
  const base = exact.length > 0 ? exact : patternValues(key);
  return sortSuggestions([...extra, ...base], query).slice(0, limit);
}
