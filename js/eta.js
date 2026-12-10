// Примерное время прибытия к точкам маршрута.
// Формула та же, что у серверного напоминания «набрать клиента» (call-reminders):
// от последней выполненной точки (или «сейчас») + время отрезка × 1.3 на пробки + обычная стоянка на точках.
import { sbRest } from './state.js';
import { haversineDist, isValidLatLng } from './utils.js';

const TRAFFIC_FACTOR = 1.3;
const DEFAULT_DWELL = { warehouse: 15, np: 10, client: 10 };
const ONSITE_MAX = 120;
const DWELL_TTL_MS = 30 * 60000;
const DWELL_RETRY_MS = 5 * 60000;

// Обычное время стоянки по истории визитов: склад — медиана 10 последних, клиенты — 30 последних.
let dwell = { at: 0, byWh: new Map(), client: null };
let dwellLoading = false;

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Подгружает статистику стоянок раз в 30 минут. После загрузки вызывает onLoaded (перерисовать экран). */
export function ensureDwellStats(onLoaded) {
  if (dwellLoading || Date.now() - dwell.at < DWELL_TTL_MS) return;
  dwellLoading = true;
  sbRest('point_visits?select=kind,warehouse_id,onsite_min&onsite_min=not.is.null&order=done_at.desc&limit=500')
    .then(rows => {
      const byWhArr = new Map();
      const clients = [];
      (rows || []).forEach(v => {
        const n = Number(v.onsite_min);
        if (!Number.isFinite(n) || n < 1 || n > ONSITE_MAX) return;
        if (v.kind === 'client') {
          if (clients.length < 30) clients.push(n);
        } else if (v.warehouse_id != null) {
          const arr = byWhArr.get(Number(v.warehouse_id)) || [];
          if (arr.length < 10) arr.push(n);
          byWhArr.set(Number(v.warehouse_id), arr);
        }
      });
      const byWh = new Map();
      byWhArr.forEach((arr, id) => byWh.set(id, median(arr)));
      dwell = { at: Date.now(), byWh, client: median(clients) };
      onLoaded?.();
    })
    .catch(e => {
      console.warn('ETA: статистика стоянок не загрузилась', e);
      dwell.at = Date.now() - DWELL_TTL_MS + DWELL_RETRY_MS; // повторим через 5 минут
    })
    .finally(() => { dwellLoading = false; });
}

function dwellMin(st) {
  if (st.type === 'warehouse') return dwell.byWh.get(Number(st.warehouseId)) ?? DEFAULT_DWELL.warehouse;
  if (st.type === 'np_drop') return dwell.byWh.get(Number(st.npBranchId)) ?? DEFAULT_DWELL.np;
  if (st.type === 'finish') return 0;
  return dwell.client ?? DEFAULT_DWELL.client;
}

/**
 * Прогноз по всем точкам маршрута. Возвращает массив той же длины, что steps:
 * для невыполненных точек { etaMs, minutesLeft, onSite }, для выполненных и точек без координат — null.
 */
export function forecastRoute(steps, start, nowMs = Date.now()) {
  const out = new Array(steps.length).fill(null);
  if (!Array.isArray(steps) || !steps.length) return out;

  const doneTimes = steps.filter(s => s.done && s.doneAt).map(s => Number(s.doneAt));
  let t = doneTimes.length ? Math.max(...doneTimes) : nowMs;
  let prev = start && isValidLatLng(Number(start.lat), Number(start.lng)) ? start : null;
  let first = true;

  steps.forEach((st, i) => {
    const hasPos = isValidLatLng(Number(st.lat), Number(st.lng));
    if (st.done) {
      if (hasPos) prev = st;
      return;
    }
    if (!hasPos) return;

    // Время отрезка приходит от построителя маршрута. Если его ещё нет — грубо по прямой.
    let legMin = st.legMin == null ? NaN : Number(st.legMin);
    if (!Number.isFinite(legMin)) {
      legMin = prev ? haversineDist(Number(prev.lat), Number(prev.lng), Number(st.lat), Number(st.lng)) * 1.25 * 1.8 : 0;
    }

    let arrive;
    let onSite = false;
    if (first && st.arrivedAt) {
      arrive = Number(st.arrivedAt);
      onSite = true;
    } else {
      arrive = t + legMin * TRAFFIC_FACTOR * 60000;
      if (first) arrive = Math.max(arrive, nowMs); // опаздываем — раньше «сейчас» не приедем
    }
    out[i] = { etaMs: arrive, minutesLeft: Math.round((arrive - nowMs) / 60000), onSite };

    t = arrive + dwellMin(st) * 60000;
    if (onSite) t = Math.max(t, nowMs); // стоим дольше обычного — следующие точки сдвигаются
    prev = st;
    first = false;
  });
  return out;
}

export function clockLabel(ms) {
  return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function leftLabel(min) {
  if (min <= 1) return 'уже скоро';
  if (min < 60) return `через ${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `через ${h} ч ${m} мин` : `через ${h} ч`;
}

/** «🕒 ≈ 15:40 · через 35 мин» или «📍 на месте». */
export function etaText(f, { short = false } = {}) {
  if (!f) return '';
  if (f.onSite) return '📍 на месте';
  return short ? `🕒 ≈ ${clockLabel(f.etaMs)}` : `🕒 ≈ ${clockLabel(f.etaMs)} · ${leftLabel(f.minutesLeft)}`;
}
