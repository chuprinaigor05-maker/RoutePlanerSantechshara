// Чистые функции без DOM, Supabase и Google Maps.
// Их можно тестировать в Node без браузера (см. tests/routing.test.mjs).

export const PICKUP_MARKER = '__WAREHOUSE_PICKUP__';
export const DRIVER_STALE_MS = 2 * 60 * 1000; // водитель считается офлайн, если не выходил на связь 2 минуты

export function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function isPickupOnlyTask(orderObj) {
  return Boolean(orderObj && (
    orderObj.address === PICKUP_MARKER ||
    (orderObj.address && orderObj.address.startsWith('📦 Забор со склада'))
  ));
}

// Нормализация украинского номера в формат +380XXXXXXXXX
export function normalizeUaPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('0')) return '+38' + digits;
  if (digits.length === 12 && digits.startsWith('380')) return '+' + digits;
  if (digits.length === 9) return '+380' + digits;
  return '+' + digits;
}

// Экранирование для вставки в innerHTML. Все данные из БД проходят через неё.
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Водитель онлайн только если недавно присылал координаты.
export function isDriverStale(driver, now = Date.now(), maxAgeMs = DRIVER_STALE_MS) {
  const ts = Date.parse(driver.updated_at || '');
  if (Number.isNaN(ts)) return true;
  return now - ts > maxAgeMs;
}

// Заказы, у которых есть ссылка на склад, которого уже нет в базе.
// Без этой проверки такой заказ никогда не станет «готовым» и молча выпадает из маршрута.
export function findOrphanOrders(orders, warehouses) {
  const knownIds = new Set(warehouses.map(w => Number(w.id)));
  return orders.filter(o => (o.warehouse_ids || []).some(id => !knownIds.has(Number(id))));
}

// Ссылки Google Maps: до 9 точек в одной ссылке, соседние части перекрываются на одну точку,
// чтобы маршрут не рвался между частями.
export function splitIntoLinkedChunks(steps, chunkSize = 9) {
  if (!steps || steps.length === 0) return [];
  const chunks = [];
  const step = chunkSize - 1;
  for (let i = 0; i < steps.length; i += step) {
    chunks.push(steps.slice(i, i + chunkSize));
    if (i + chunkSize >= steps.length) break;
  }
  return chunks;
}
