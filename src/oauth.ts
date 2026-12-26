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
const RESULT_KEY = 'otc.osm.oauthResult';
const PENDING_KEY = 'otc.osm.oauthPending';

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

export async function beginOsmLogin(): Promise<OsmUser | null> {
  const clientId = osmClientId();
  if (!clientId) throw new Error('OSM_CLIENT_ID_NOT_CONFIGURED');
  // Окно входа открываем СИНХРОННО (до await), иначе браузер заблокирует popup.
  let popup: Window | null = null;
  try {
    const sw = Math.min(680, Math.max(420, window.screen?.availWidth ?? 680));
    const sh = Math.min(820, Math.max(560, window.screen?.availHeight ?? 820));
    const left = Math.max(0, Math.round(((window.screen?.availWidth ?? sw) - sw) / 2));
    const top = Math.max(0, Math.round(((window.screen?.availHeight ?? sh) - sh) / 2));
    popup = window.open('about:blank', 'osm-transit-oauth',
      'width=' + sw + ',height=' + sh + ',left=' + left + ',top=' + top + ',menubar=no,toolbar=no,location=yes,status=no,resizable=yes,scrollbars=yes');
  } catch { popup = null; }
  let challenge: string;
  const verifier = randomToken(64);
  const state = randomToken(24);
  try {
    challenge = await pkceChallenge(verifier);
    sessionStorage.setItem(VERIFIER_KEY, verifier);
    sessionStorage.setItem(STATE_KEY, state);
    try { localStorage.removeItem(RESULT_KEY); localStorage.setItem(PENDING_KEY, JSON.stringify({ state, popup: !!popup, at: Date.now() })); } catch { /* ignore */ }
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: osmRedirectUri(),
      scope: OSM_SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const authUrl = OSM_AUTH_URL + '?' + params.toString();
    if (!popup) {
      // Popup заблокирован — старый полноэкранный переход.
      window.location.assign(authUrl);
      return null;
    }
    popup.location.replace(authUrl);
    return await waitForOsmPopup(popup, state);
  } catch (error) {
    try { popup?.close(); } catch { /* ignore */ }
    throw error;
  }
}

interface PopupOAuthPayload {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

/** Ждём результат OAuth из popup: через postMessage, storage-событие или опрос localStorage. */
function waitForOsmPopup(popup: Window, expectedState: string): Promise<OsmUser> {
  return new Promise<OsmUser>((resolve, reject) => {
    let done = false;
    let poll = 0;
    let timeoutTimer = 0;
    const cleanup = (): void => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('storage', onStorage);
      if (poll) window.clearInterval(poll);
      if (timeoutTimer) window.clearTimeout(timeoutTimer);
      try { localStorage.removeItem(PENDING_KEY); localStorage.removeItem(RESULT_KEY); } catch { /* ignore */ }
      try { if (!popup.closed) popup.close(); } catch { /* ignore */ }
    };
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      cleanup();
      fn();
    };
    const readStored = (): PopupOAuthPayload | null => {
      try {
        const raw = localStorage.getItem(RESULT_KEY);
        if (!raw) return null;
        localStorage.removeItem(RESULT_KEY);
        return JSON.parse(raw) as PopupOAuthPayload;
      } catch { return null; }
    };
    const handle = (payload: PopupOAuthPayload | null): void => {
      if (!payload || done) return;
      if (payload.state && payload.state !== expectedState) return;
      if (payload.error) {
        finish(() => reject(new Error(payload.error_description || payload.error || 'OAuth error')));
        return;
      }
      if (!payload.code) return;
      const code = payload.code;
      finish(() => {
        completeOsmLoginWithCode(code, expectedState).then(resolve, reject);
      });
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as (PopupOAuthPayload & { type?: string }) | null;
      if (!data || data.type !== 'osm-oauth-result') return;
      handle(data);
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== RESULT_KEY || !event.newValue) return;
      try { handle(JSON.parse(event.newValue) as PopupOAuthPayload); } catch { /* ignore */ }
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('storage', onStorage);
    // Не reject-им по popup.closed: при строгих политикам (COOP) ссылка на окно может
    // считаться закрытой, пока пользователь ещё вводит пароль на osm.org. Ждём результат
    // в localStorage до таймаута; окно-попап закрывается само после callback.
    timeoutTimer = window.setTimeout(() => {
      finish(() => reject(new Error('Время ожидания входа через OpenStreetMap истекло — попробуйте ещё раз')));
    }, 10 * 60 * 1000);
    poll = window.setInterval(() => {
      if (done) return;
      const stored = readStored();
      if (stored) handle(stored);
    }, 400);
  });
}

async function completeOsmLoginWithCode(code: string, state: string): Promise<OsmUser> {
  try { localStorage.removeItem(PENDING_KEY); } catch { /* ignore */ }
  const expectedState = sessionStorage.getItem(STATE_KEY) || '';
  const verifier = sessionStorage.getItem(VERIFIER_KEY) || '';
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  if (!expectedState || state !== expectedState) throw new Error('OAuth state не совпал');
  if (!verifier) throw new Error('Нет PKCE verifier — начните вход заново');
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
  // В popup-сценарии callback перехватывает ранний скрипт в index.html и закрывает окно;
  // сюда попадаем только при полноэкранном fallback-переходе.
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
  cleanAuthParamsFromUrl();
  return completeOsmLoginWithCode(code, state);
}

export function logoutOsm(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch { /* не критично */ }
}
