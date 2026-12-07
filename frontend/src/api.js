/**
 * src/api.js: every backend call goes through apiFetch.
 *  - VITE_API_URL: backend base URL for hosted builds (e.g. https://13-204-84-176.sslip.io).
 *    Empty locally, where Vite proxies /api to 127.0.0.1:3001.
 *  - Access key: a public backend requires one (APP_ACCESS_KEY on the server). It is asked for once,
 *    kept in this browser and sent as the x-access-key header. A 401 clears it and asks again.
 */
const BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const KEY_STORAGE = 'sql-agent-access-key';

export const getAccessKey = () => localStorage.getItem(KEY_STORAGE) || '';
export const setAccessKey = (k) => localStorage.setItem(KEY_STORAGE, k.trim());

export async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const key = getAccessKey();
  if (key) headers['x-access-key'] = key;
  // 502/503/504 come from the HTTPS proxy while the backend restarts (e.g. during a deploy): the request
  // never reached the app, so it is safe to retry. Waits up to ~30 s before giving up.
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${BASE}${path}`, { ...options, headers });
    if (![502, 503, 504].includes(res.status) || attempt >= 5) break;
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
  }
  if (res.status === 401) {
    localStorage.removeItem(KEY_STORAGE);
    window.dispatchEvent(new Event('auth-required'));
  }
  return res;
}
