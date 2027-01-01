/** Разрешённые для OSM спутниковые подложки (из editor-layer-index / iD / JOSM). */
export type SatelliteProviderId = 'esri' | 'esri-clarity' | 'bing' | 'mapbox';

export interface SatelliteProvider {
  id: SatelliteProviderId;
  /** Короткое название для переключателя внутри «Спутника». */
  name: string;
  /** Атрибуция провайдера. */
  attribution: string;
  /** Максимальный зум плиток провайдера. */
  maxZoom: number;
  /** Нужно ли проверять серые заглушки «снимок ещё не готов». */
  checkPlaceholder?: boolean;
  /** Есть ли у провайдера растровые тайлы подписей Esri, которые можно наложить в 2D. */
  labelsOverlay?: boolean;
  /** Нужен ли пользовательский access token (Mapbox). */
  requiresToken?: boolean;
  /** URL плитки 256×256 (Web Mercator, z/x/y). */
  tileUrl: (z: number, x: number, y: number) => string;
}

let mapboxToken = '';
export function setMapboxToken(token: string): void {
  mapboxToken = (token ?? '').trim();
}
export function getMapboxToken(): string {
  return mapboxToken;
}

/** Quadkey для Bing Maps (схема тайлов Bing). */
export function bingQuadkey(x: number, y: number, z: number): string {
  let key = '';
  for (let i = z; i > 0; i--) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if (x & mask) digit += 1;
    if (y & mask) digit += 2;
    key += digit;
  }
  return key;
}

export const SATELLITE_PROVIDERS: Record<SatelliteProviderId, SatelliteProvider> = {
  esri: {
    id: 'esri',
    name: 'Esri',
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    maxZoom: 19,
    checkPlaceholder: true,
    labelsOverlay: true,
    tileUrl: (z, x, y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x,
  },
  'esri-clarity': {
    id: 'esri-clarity',
    name: 'Esri Clarity',
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics (Clarity)',
    maxZoom: 19,
    checkPlaceholder: true,
    labelsOverlay: true,
    tileUrl: (z, x, y) => 'https://clarity.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x,
  },
  bing: {
    id: 'bing',
    name: 'Bing',
    attribution: 'Imagery © Microsoft, Bing Maps Aerial',
    maxZoom: 19,
    tileUrl: (z, x, y) => {
      const sub = (Math.abs(x + y) % 4);
      return 'https://ecn.t' + sub + '.tiles.virtualearth.net/tiles/a' + bingQuadkey(x, y, z) + '.jpeg?g=1';
    },
  },
  mapbox: {
    id: 'mapbox',
    name: 'Mapbox',
    attribution: 'Imagery © Mapbox, Maxar',
    maxZoom: 19,
    requiresToken: true,
    tileUrl: (z, x, y) => 'https://api.mapbox.com/v4/mapbox.satellite/' + z + '/' + x + '/' + y + '.jpg?access_token=' + encodeURIComponent(mapboxToken),
  },
};

export const SATELLITE_PROVIDER_LIST: SatelliteProvider[] = [
  SATELLITE_PROVIDERS.esri,
  SATELLITE_PROVIDERS['esri-clarity'],
  SATELLITE_PROVIDERS.bing,
  SATELLITE_PROVIDERS.mapbox,
];

export const DEFAULT_SATELLITE_PROVIDER: SatelliteProviderId = 'esri';

export function isSatelliteProviderId(value: unknown): value is SatelliteProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SATELLITE_PROVIDERS, value);
}

export function satelliteProvider(id: SatelliteProviderId | string | null | undefined): SatelliteProvider {
  return isSatelliteProviderId(id) ? SATELLITE_PROVIDERS[id] : SATELLITE_PROVIDERS[DEFAULT_SATELLITE_PROVIDER];
}
