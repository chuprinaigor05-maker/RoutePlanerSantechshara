
import { CONFIG } from './config.js';
import { getAccessToken, forceRefresh, hasSession } from './auth.js';
import { localDateStr, normalizeUaPhone, haversineDist } from './utils.js';

// Совместимость: старые версии модулей импортируют эти имена из state.js.
export { normalizeUaPhone, haversineDist };
export const todayStr = localDateStr();

// Если Telegram SDK не загрузился (блокировка, офлайн), не даём ему уронить весь модуль.
const telegramStub = {
  ready() {},
  expand() {},
  initDataUnsafe: {},
  HapticFeedback: null,
  openLink(url) { window.open(url, '_blank', 'noopener'); },
  openTelegramLink(url) { window.open(url, '_blank', 'noopener'); }
};

export const tg = window.Telegram?.WebApp ?? telegramStub;
tg.ready?.();
tg.expand?.();
// Шапка и фон Telegram в цвет приложения (фон приложения = secondary_bg_color).
try {
  tg.setHeaderColor?.('secondary_bg_color');
  tg.setBackgroundColor?.('secondary_bg_color');
} catch (e) { /* старые версии Telegram — не критично */ }

let toastTimer = null;
/** Короткое всплывающее сообщение внизу экрана (вместо alert для успешных действий). */
export function showToast(text, ms = 2200) {
  let el = document.getElementById('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// Realtime ходит с токеном пользователя: после включения RLS без него события не придут.
export let supabase;
export const PICKUP_MARKER = '__WAREHOUSE_PICKUP__';

/** Сегодняшняя дата по локальному времени (вычисляется при каждом вызове, не один раз при загрузке). */
export const getToday = () => localDateStr();

export function getTomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return localDateStr(d);
}

/** Задачу перенесли на другой день — сегодня её нет в маршруте. */
export function isPostponed(o) {
  return Boolean(o?.postponed_until) && String(o.postponed_until) > getToday();
}

const ONLINE_WINDOW_MS = 30 * 60 * 1000; // водитель считается онлайн, если отметка моложе 30 минут
const RADIUS_KEY = 'driver_nearby_radius_km';

function readSavedRadius() {
  try {
    const v = parseFloat(localStorage.getItem(RADIUS_KEY));
    if (!Number.isNaN(v) && v >= 1 && v <= 100) return v;
  } catch (e) { /* localStorage недоступен — берём значение по умолчанию */ }
  return 10;
}

export const state = {
  currentUser: null,
  appUsers: [],
  warehouses: [],
  orders: [],
  ordersLoaded: false,   // пока false, маршруты не фильтруются по задачам (список ещё не пришёл)
  requisites: [],
  driverLocations: [],
  selectedWhForOrder: new Set(),
  currentTaskMode: 'delivery',

  // Маршрут: builtRouteSteps — то, что показано на экране. routeOwnerId — чей это маршрут.
  builtRouteSteps: [],
  activeRouteStart: null,
  activeRouteStats: '',
  activeRouteDate: null,
  routeOwnerId: null,
  routeBusy: false,      // пока true, опрос не перезаписывает локальный маршрут
  lastRouteKey: null,

  pickTarget: null,
  nearbyRadiusKm: readSavedRadius(),
  activeChatPhoneForModal: '',
  openDriverId: null,

  lastKnownCoords: null,
  lastSentTimestamp: 0,

  gmap: null,
  geocoder: null,
  trafficLayer: null,
  isTrafficOn: false,
  isHybrid: false,
  sharedInfoWindow: null,
  gWhMarkers: [],
  gDriverMarkers: [],
  gRouteOverlays: [],
  gHighlightOverlays: [],
  routeCache: null
};

// ---------- Роли ----------
// ВНИМАНИЕ: это только UI-подсказки. Реальную защиту данных должна давать база (RLS / серверная проверка).
export const currentRole = () => state.currentUser?.role ?? null;
export const canManageWarehouses = () => currentRole() === 'admin' || state.currentUser?.is_admin === true;
export const canManageRoute = () => ['admin', 'driver'].includes(currentRole());
export const canBroadcastLocation = () => canManageRoute();

// ---------- Водители ----------
export function isDriverOnline(d) {
  if (!d || !d.is_online) return false;
  const t = Date.parse(d.updated_at);
  return Number.isFinite(t) && Date.now() - t < ONLINE_WINDOW_MS;
}

export function getActiveDriverRecord() {
  return state.driverLocations.find(isDriverOnline) || state.driverLocations[0] || null;
}

export function getEffectiveRadiusKm() {
  const activeDriver = getActiveDriverRecord();
  if (currentRole() === 'driver' || currentRole() === 'admin') {
    return state.nearbyRadiusKm;
  }
  const dbRadius = parseFloat(activeDriver?.nearby_radius_km);
  if (!Number.isNaN(dbRadius) && dbRadius >= 1 && dbRadius <= 100) return dbRadius;
  return state.nearbyRadiusKm;
}

// ---------- Задачи ----------
export function isPickupOnlyTask(orderObj) {
  return Boolean(orderObj) && (
    orderObj.address === PICKUP_MARKER ||
    (typeof orderObj.address === 'string' && orderObj.address.startsWith('📦 Забор со склада'))
  );
}

export function getManagerDisplayName(managerId) {
  if (!managerId) return '';
  const found = state.appUsers.find(u => Number(u.telegram_id) === Number(managerId));
  return found ? found.full_name : '';
}

// ---------- Вибрация ----------
export function haptic(kind = 'success') {
  const h = tg.HapticFeedback;
  if (!h) return;
  if (kind === 'success' || kind === 'error' || kind === 'warning') h.notificationOccurred?.(kind);
  else if (kind === 'select') h.selectionChanged?.();
  else h.impactOccurred?.(kind); // 'light' | 'medium' | 'heavy'
}

// ---------- Сеть ----------
export async function sbRest(path, options = {}, retried = false) {
  const url = `${CONFIG.SUPABASE_URL}/rest/v1/${path}`;
  // Кто делает запрос, база узнаёт из токена сессии (вход через tg-auth), а права проверяет RLS.
  const token = (await getAccessToken()) || CONFIG.SUPABASE_KEY;
  const headers = {
    'apikey': CONFIG.SUPABASE_KEY,
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && hasSession() && !retried) {
    // Токен протух раньше срока (сон телефона, сбитые часы) — обновляем и повторяем один раз.
    await forceRefresh();
    return sbRest(path, options, true);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export async function setupRealtimeSubscriptions(handlers) {
  try {
    const {createClient} = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY, {
  accessToken: async () => (await getAccessToken()) || CONFIG.SUPABASE_KEY
});
    supabase
      .channel('public:all-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => handlers.onOrders?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'warehouses' }, () => handlers.onWarehouses?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'requisites' }, () => handlers.onRequisites?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations' }, () => handlers.onDriverLocations?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'app_users' }, () => handlers.onUsers?.())
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') handlers.onFallbackPoll?.();
      });
  } catch (e) {
    console.warn('Realtime fallback:', e);
  }
}

// ---------- Внешние ссылки и буфер ----------
export function openExternalUrl(url) {
  if (typeof tg.openLink === 'function') tg.openLink(url);
  else window.open(url, '_blank', 'noopener');
}

export function openTelegramChat(rawPhone) {
  const phone = normalizeUaPhone(rawPhone);
  if (!phone) {
    alert('Номер телефона не указан или некорректен');
    return;
  }
  const url = `https://t.me/${phone}`;
  if (typeof tg.openTelegramLink === 'function') tg.openTelegramLink(url);
  else openExternalUrl(url);
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}

/** Возвращает Promise<boolean>. */
export function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}
