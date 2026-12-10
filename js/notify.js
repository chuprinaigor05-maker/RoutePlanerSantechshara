import { CONFIG } from './config.js';
import { getAccessToken } from './auth.js';

/**
 * Итоги маршрута админам. Функция сама узнаёт водителя по сессии и не шлёт повтор,
 * если с прошлого отчёта новых точек не добавилось.
 * Возвращает { ok, sent, skipped?, error? }.
 */
export async function sendRouteReport() {
  try {
    const access = await getAccessToken();
    if (!access) return { ok: false, error: 'нет входа' };
    const r = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/daily-report`, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'apikey': CONFIG.SUPABASE_KEY,
        'Authorization': `Bearer ${access}`
      },
      body: '{}'
    });
    const res = await r.json().catch(() => ({}));
    if (!r.ok || res?.error) return { ok: false, error: res?.error || `HTTP ${r.status}` };
    return { ok: true, sent: Number(res.sent) || 0, skipped: res.skipped };
  } catch (err) {
    console.warn('Итоги маршрута:', err);
    return { ok: false, error: err.message || 'нет связи' };
  }
}

/**
 * Отправка уведомления через Edge Function.
 * keepalive — запрос доходит, даже если мини-апп сразу закрыли.
 * Возвращает { ok, error } — ошибки не мешают работе приложения.
 */
export async function notify(type, orderId, actorId, extra = {}) {
  try {
    const r = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/notify`, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'apikey': CONFIG.SUPABASE_KEY,
        'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`
      },
      body: JSON.stringify({
        type,
        order_id: orderId ?? null,
        actor_id: actorId ?? null,
        ...extra
      })
    });
    const res = await r.json().catch(() => ({}));
    if (!r.ok || res?.error) {
      const error = res?.error || `HTTP ${r.status}`;
      console.warn('notify: ошибка', error, res);
      return { ok: false, error };
    }
    if (res?.failed) {
      console.warn('notify: не доставлено', res);
      return { ok: false, error: 'не доставлено получателю' };
    }
    if (res?.sent === 0) {
      return { ok: false, error: 'нет получателей (в базе нет водителя)' };
    }
    return { ok: true };
  } catch (err) {
    console.warn('notify error:', err);
    return { ok: false, error: err.message || 'нет связи' };
  }
}
