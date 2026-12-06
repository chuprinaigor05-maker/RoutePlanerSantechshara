import { CONFIG } from './config.js';

/**
 * Отправка уведомления через Edge Function.
 * Ошибки не мешают работе приложения, только пишутся в консоль.
 */
export function notify(type, orderId, actorId, extra = {}) {
  fetch(`${CONFIG.SUPABASE_URL}/functions/v1/notify`, {
    method: 'POST',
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
  })
    .then(r => r.json().catch(() => ({})))
    .then(res => { if (res?.failed) console.warn('notify: не доставлено', res); })
    .catch(err => console.warn('notify error:', err));
}
