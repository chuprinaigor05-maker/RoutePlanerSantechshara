// Чистые вспомогательные функции: без DOM и без общего состояния.

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Экранирует значение для вставки в HTML (и в тело, и в атрибуты).
 * Любые данные из БД, Telegram или Google API — только через esc().
 */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** Число или null. Принимает и "50,45" (запятая как разделитель). */
export function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export function isValidLatLng(lat, lng) {
  return typeof lat === 'number' && typeof lng === 'number'
    && Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/** Дата YYYY-MM-DD по локальному времени пользователя (не UTC). */
export function localDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatTime(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Приводит телефон к +380XXXXXXXXX. Пустая строка, если результат не похож на номер. */
export function normalizeUaPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  let out;
  if (digits.length === 10 && digits.startsWith('0')) out = '+38' + digits;
  else if (digits.length === 12 && digits.startsWith('380')) out = '+' + digits;
  else if (digits.length === 9) out = '+380' + digits;
  else out = '+' + digits;
  return /^\+\d{10,15}$/.test(out) ? out : '';
}

/** Убирает «, Україна» / «, Украина» в конце адреса. */
export function stripCountry(label) {
  return String(label ?? '').replace(/,\s*(Україна|Украина)\s*$/i, '').trim();
}
