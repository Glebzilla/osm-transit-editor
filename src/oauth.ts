/**
 * OAuth 2.0 (Authorization Code + PKCE) для OpenStreetMap.
 * Публичный клиент без секрета: безопасно для статического сайта на GitHub Pages.
 * Пока используется только для входа/показа имени; токен с write_api готов для будущей загрузки.
 */
export const OSM_CLIENT_ID = 'Jra7TKjwtKhnfzet6ohlvTKT1d48fiWGtp05AKdyGSo';
const OSM_AUTH_URL = 'https://www.openstreetmap.org/oauth2/authorize';
const OSM_TOKEN_URL = 'https://www.openstreetmap.org/oauth2/token';
const OSM_USER_URL = 'https://api.openstreetmap.org/api/0.6/user/details.json';
const OSM_SCOPE = 'read_prefs write_api';
const TOKEN_KEY = 'otc.osm.token';
const USER_KEY = 'otc.osm.user';
const VERIFIER_KEY = 'otc.osm.verifier';
const STATE_KEY = 'otc.osm.state';

export interface OsmUser {
  id: number;
  displayName: string;
}

export function osmClientId(): string {
  try {
    return localStorage.getItem('otc.osm.clientId') || OSM_CLIENT_ID;
  } catch {
    return OSM_CLIENT_ID;
  }
}

function osmRedirectUri(): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/index\.html$/, '');
  return url.toString();
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomToken(length = 64): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export function getStoredOsmUser(): OsmUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { id?: number; displayName?: string };
    if (typeof parsed.id !== 'number' || !parsed.displayName) return null;
    return { id: parsed.id, displayName: parsed.displayName };
  } catch {
    return null;
  }
}

export function getOsmToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function beginOsmLogin(): Promise<void> {
  const clientId = osmClientId();
  if (!clientId) throw new Error('OSM_CLIENT_ID_NOT_CONFIGURED');
  const verifier = randomToken(64);
  const state = randomToken(24);
  const challenge = await pkceChallenge(verifier);
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: osmRedirectUri(),
    scope: OSM_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  window.location.assign(OSM_AUTH_URL + '?' + params.toString());
}

function cleanAuthParamsFromUrl(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('code') && !url.searchParams.has('state') && !url.searchParams.has('error')) return;
  url.searchParams.delete('code');
  url.searchParams.delete('state');
  url.searchParams.delete('error');
  url.searchParams.delete('error_description');
  window.history.replaceState(window.history.state, '', url);
}

/** Завершает вход после возврата с osm.org. Возвращает пользователя или null, если это обычная загрузка. */
export async function completeOsmLogin(): Promise<OsmUser | null> {
  const params = new URLSearchParams(window.location.search);
  const error = params.get('error');
  if (error) {
    const description = params.get('error_description') || error;
    cleanAuthParamsFromUrl();
    throw new Error(description);
  }
  const code = params.get('code');
  if (!code) return null;
  const state = params.get('state') || '';
  const expectedState = sessionStorage.getItem(STATE_KEY) || '';
  const verifier = sessionStorage.getItem(VERIFIER_KEY) || '';
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  cleanAuthParamsFromUrl();
  if (!expectedState || state !== expectedState) throw new Error('OAuth state не совпал');
  if (!verifier) throw new Error('Нет PKCE verifier — попробуйте войти заново');
  const clientId = osmClientId();
  if (!clientId) throw new Error('OSM_CLIENT_ID не настроен');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: osmRedirectUri(),
    client_id: clientId,
    code_verifier: verifier,
  });
  const tokenRes = await fetch(OSM_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  if (!tokenRes.ok) {
    const text = await tokenRes.text().catch(() => '');
    throw new Error('OSM token ' + tokenRes.status + (text ? ': ' + text.slice(0, 160) : ''));
  }
  const tokenJson = await tokenRes.json() as { access_token?: string };
  if (!tokenJson.access_token) throw new Error('OSM не вернул access_token');
  const token = tokenJson.access_token;
  const userRes = await fetch(OSM_USER_URL, { headers: { Authorization: 'Bearer ' + token } });
  if (!userRes.ok) throw new Error('OSM user details ' + userRes.status);
  const userJson = await userRes.json() as { user?: { id?: number; display_name?: string } };
  const displayName = userJson.user?.display_name || '';
  const id = Number(userJson.user?.id);
  if (!displayName || !Number.isFinite(id)) throw new Error('OSM не вернул данные пользователя');
  const user: OsmUser = { id, displayName };
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  return user;
}

export function logoutOsm(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch { /* не критично */ }
}
