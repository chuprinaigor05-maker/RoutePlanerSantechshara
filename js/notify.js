import { CONFIG } from './config.js';

/** Отправляет уведомление через Edge Function. Ошибка не блокирует интерфейс. */
export async function notify(type, orderId, actorId) {
  try {
    const res = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/notify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': CONFIG.SUPABASE_KEY,
        'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`
      },
      body: JSON.stringify({ type, order_id: Number(orderId), actor_id: Number(actorId) })
    });
    if (!res.ok) console.warn('notify failed:', res.status, await res.text().catch(() => ''));
  } catch (err) {
    console.warn('notify error:', err);
  }
}
