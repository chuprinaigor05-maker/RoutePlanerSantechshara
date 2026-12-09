// Вход через Telegram: функция tg-auth проверяет подпись initData и выдаёт сессию Supabase.
// С этой сессией база знает, кто делает запрос, и правила RLS пускают только своих.
import { CONFIG } from './config.js';

let session = null;       // { access, refresh, exp }
let refreshing = null;    // общий промис обновления, чтобы параллельные запросы не обновляли токен по нескольку раз
let lastInitData = '';

function saveSession(body) {
  session = {
    access: body.access_token,
    refresh: body.refresh_token,
    exp: Number(body.expires_at) * 1000
  };
}

/** Вход. Возвращает строку app_users. Ошибка содержит .status (401 подпись, 403 отключён). */
export async function signInWithTelegram(initData) {
  lastInitData = String(initData || '');
  const res = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/tg-auth`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': CONFIG.SUPABASE_KEY,
      'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`
    },
    body: JSON.stringify({ initData: lastInitData })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  saveSession(body);
  return body.user;
}

async function refreshSession() {
  const res = await fetch(`${CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': CONFIG.SUPABASE_KEY },
    body: JSON.stringify({ refresh_token: session.refresh })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(body.error_description || body.msg || `HTTP ${res.status}`);
  saveSession(body);
}

/** Обновить токен сейчас. Если обновить не вышло — входим заново по той же initData. */
export async function forceRefresh() {
  if (!session) return null;
  refreshing ||= refreshSession()
    .catch(async (e) => {
      console.warn('Не удалось обновить сессию, вход заново:', e);
      await signInWithTelegram(lastInitData);
    })
    .finally(() => { refreshing = null; });
  try {
    await refreshing;
  } catch (e) {
    console.warn('Повторный вход не удался:', e);
  }
  return session?.access || null;
}

/** Токен для запросов к базе; null — входа нет (тогда запросы идут с публичным ключом). */
export async function getAccessToken() {
  if (!session) return null;
  if (Date.now() < session.exp - 60000) return session.access;
  return forceRefresh();
}

export const hasSession = () => Boolean(session);
