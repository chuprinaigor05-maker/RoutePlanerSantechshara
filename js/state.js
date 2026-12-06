import { CONFIG } from './config.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

export const tg = window.Telegram.WebApp;
tg.ready();
tg.expand();

export const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY);
export const PICKUP_MARKER = '__WAREHOUSE_PICKUP__';
export const todayStr = new Date().toISOString().split('T')[0];

const savedRadius = parseFloat(localStorage.getItem('driver_nearby_radius_km'));

export const state = {
  currentUser: null,
  appUsers: [],
  warehouses: [],
  orders: [],
  requisites: [],
  driverLocations: [],
  selectedWhForOrder: new Set(),
  currentTaskMode: 'delivery', // 'delivery' | 'pickup'
  builtRouteSteps: [],
  activeRouteStart: null,
  activeRouteStats: '',
  activeRouteDate: null,
  pickTarget: null,
  nearbyRadiusKm: (!isNaN(savedRadius) && savedRadius >= 1 && savedRadius <= 100) ? savedRadius : 10,
  activeChatPhoneForModal: '',

  // GPS
  isGpsTracking: false,
  gpsWatchId: null,
  gpsBackupTimerId: null,
  lastSentTimestamp: 0,
  lastKnownCoords: null,
  wakeLockSentinel: null,

  // Google Maps
  gmap: null,
  geocoder: null,
  trafficLayer: null,
  isTrafficOn: false,
  isHybrid: false,
  sharedInfoWindow: null,
  gWhMarkers: [],
  gDriverMarkers: [],
  gRouteOverlays: [],
  gHighlightOverlays: []
};

export function getActiveDriverRecord() {
  return state.driverLocations.find(d => d.is_online) || state.driverLocations[0] || null;
}

export function getEffectiveRadiusKm() {
  const activeDriver = getActiveDriverRecord();
  if (state.currentUser?.role === 'driver' || state.currentUser?.role === 'admin') {
    return state.nearbyRadiusKm;
  }
  const dbRadius = parseFloat(activeDriver?.nearby_radius_km);
  if (!isNaN(dbRadius) && dbRadius >= 1 && dbRadius <= 100) {
    return dbRadius;
  }
  return state.nearbyRadiusKm;
}

export function canManageWarehouses() {
  return state.currentUser && state.currentUser.role === 'admin';
}

export function isPickupOnlyTask(orderObj) {
  return orderObj && (
    orderObj.address === PICKUP_MARKER ||
    (orderObj.address && orderObj.address.startsWith('📦 Забор со склада'))
  );
}

export function getManagerDisplayName(managerId) {
  if (!managerId) return '';
  const found = state.appUsers.find(u => Number(u.telegram_id) === Number(managerId));
  return found ? found.full_name : '';
}

export function normalizeUaPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('0')) return '+38' + digits;
  if (digits.length === 12 && digits.startsWith('380')) return '+' + digits;
  if (digits.length === 9) return '+380' + digits;
  return '+' + digits;
}

export function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function sbRest(path, options = {}) {
  const url = `${CONFIG.SUPABASE_URL}/rest/v1/${path}`;
  const tgId = state.currentUser?.telegram_id || tg.initDataUnsafe?.user?.id || '';
  const headers = {
    'apikey': CONFIG.SUPABASE_KEY,
    'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`, 'Content-Type': 'application/json', ...(tgId ? { 'x-telegram-id': String(tgId) } : {}), ...(options.headers \vert{}\vert{} {}) }; const res = await fetch(url, { ...options, headers }); if (!res.ok) { const errText = await res.text(); throw new Error(`HTTP ${res.status}: ${errText}`); } const text = await res.text(); return text ? JSON.parse(text) : null; }  export function setupRealtimeSubscriptions(handlers) { try { supabase .channel('public:all-changes') .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => handlers.onOrders?.()) .on('postgres_changes', { event: '*', schema: 'public', table: 'warehouses' }, () => handlers.onWarehouses?.()) .on('postgres_changes', { event: '*', schema: 'public', table: 'requisites' }, () => handlers.onRequisites?.()) .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations' }, () => handlers.onDriverLocations?.()) .on('postgres_changes', { event: '*', schema: 'public', table: 'app_users' }, () => handlers.onUsers?.()) .subscribe((status) => { if (status === 'CHANNEL_ERROR' \vert{}\vert{} status === 'TIMED_OUT') { handlers.onFallbackPoll?.(); } }); } catch (e) { console.warn('Realtime fallback:', e); } } ```  #### Файл 2: `js/gps.js` ```javascript import { state, tg, todayStr, sbRest, getActiveDriverRecord, getEffectiveRadiusKm } from './state.js'; import { hydrateSharedRouteFromDrivers } from './route.js';  let driversMapCallback = null; let driverPopupBuilder = null;  export function registerGpsCallbacks({ onRenderDriversOnMap, onBuildDriverPopup }) { driversMapCallback = onRenderDriversOnMap; driverPopupBuilder = onBuildDriverPopup; }  export function updateDriverRadiusUI() { const effectiveRadius = getEffectiveRadiusKm(); const valEl = document.getElementById('driver-radius-value'); const customInput = document.getElementById('driver-radius-custom'); if (valEl) valEl.textContent = `${effectiveRadius} км`;
  if (customInput && document.activeElement !== customInput) {
    customInput.value = effectiveRadius;
  }

  [3, 5, 10, 15, 20].forEach(preset => {
    const btn = document.getElementById(`rad-preset-${preset}`); if (!btn) return; btn.className = Number(effectiveRadius) === preset ? 'wh-btn wh-btn-map' : 'wh-btn wh-btn-edit'; }); }  async function syncRadiusToSupabase(radiusKm) { if (!state.currentUser) return; try { const existing = state.driverLocations.find(d => Number(d.driver_id) === Number(state.currentUser.telegram_id)); if (existing) { existing.nearby_radius_km = radiusKm; await sbRest(`driver_locations?driver_id=eq.${state.currentUser.telegram_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ nearby_radius_km: radiusKm })
      });
    } else {
      const fallbackLat = state.lastKnownCoords?.latitude ?? state.activeRouteStart?.lat ?? 50.4501;
      const fallbackLng = state.lastKnownCoords?.longitude ?? state.activeRouteStart?.lng ?? 30.5234;
      const newRow = {
        driver_id: state.currentUser.telegram_id,
        driver_name: state.currentUser.full_name,
        lat: fallbackLat,
        lng: fallbackLng,
        speed: 0,
        is_online: true,
        nearby_radius_km: radiusKm,
        updated_at: new Date().toISOString()
      };
      state.driverLocations.push(newRow);
      await sbRest('driver_locations?on_conflict=driver_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([newRow])
      });
    }
  } catch (err) {
    console.warn('Не удалось синхронизировать радиус в БД:', err);
  }
}

export async function saveAndApplyDriverRadius(radiusKm) {
  const num = parseFloat(radiusKm);
  if (isNaN(num) || num < 1 || num > 100) {
    alert('Укажи радиус от 1 до 100 км.');
    return;
  }
  const rounded = Math.round(num * 10) / 10;
  state.nearbyRadiusKm = rounded;
  try {
    localStorage.setItem('driver_nearby_radius_km', String(rounded));
  } catch (e) {}

  updateDriverRadiusUI();
  await syncRadiusToSupabase(rounded);

  const activeDriver = getActiveDriverRecord();
  if (activeDriver && state.gmap && state.sharedInfoWindow && driverPopupBuilder) {
    state.sharedInfoWindow.setContent(driverPopupBuilder(activeDriver));
  }
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
}

async function writeLocationToSupabase(lat, lng, speedMs = 0, reasonLabel = '') {
  if (!state.currentUser) return;
  const statusEl = document.getElementById('gps-status-text');
  const speedKmh = speedMs && speedMs > 0 ? Math.round(speedMs * 3.6) : 0;

  const routePayload = state.builtRouteSteps.length > 0
    ? {
        date: todayStr,
        start: state.activeRouteStart,
        steps: state.builtRouteSteps,
        stats: state.activeRouteStats,
        updatedAt: new Date().toISOString()
      }
    : undefined;

  const record = {
    driver_id: state.currentUser.telegram_id,
    driver_name: state.currentUser.full_name,
    lat,
    lng,
    speed: speedKmh,
    is_online: true,
    nearby_radius_km: state.nearbyRadiusKm,
    updated_at: new Date().toISOString(),
    ...(routePayload !== undefined ? { route_data: routePayload } : {})
  };

  try {
    await sbRest('driver_locations?on_conflict=driver_id', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([record])
    });

    state.lastKnownCoords = { latitude: lat, longitude: lng };
    state.lastSentTimestamp = Date.now();

    const existing = state.driverLocations.find(d => Number(d.driver_id) === Number(state.currentUser.telegram_id));
    if (existing) {
      Object.assign(existing, record);
    } else {
      state.driverLocations.push(record);
    }

    driversMapCallback?.();
    renderAdminLiveMonitor();

    if (statusEl) {
      const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      statusEl.textContent = `Точка обновлена в ${time}${reasonLabel ? ` (${reasonLabel})` : ''}`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Ошибка записи точки: ${err.message}`; } }  export async function pingDriverLocation(reasonLabel = '', fallbackCoords = null) { if (!state.currentUser \vert{}\vert{} (state.currentUser.role !== 'driver' && state.currentUser.role !== 'admin')) { return; }  const statusEl = document.getElementById('gps-status-text'); if (statusEl) statusEl.textContent = 'Фиксирую точку...';  if (!navigator.geolocation) { if (fallbackCoords && typeof fallbackCoords.lat === 'number' && typeof fallbackCoords.lng === 'number') { await writeLocationToSupabase(fallbackCoords.lat, fallbackCoords.lng, 0, reasonLabel \vert{}\vert{} 'точка'); } else if (statusEl) { statusEl.textContent = 'Геолокация недоступна на устройстве'; } return; }  navigator.geolocation.getCurrentPosition( async (pos) => { await writeLocationToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed, reasonLabel); }, async () => { if (fallbackCoords && typeof fallbackCoords.lat === 'number' && typeof fallbackCoords.lng === 'number') { await writeLocationToSupabase(fallbackCoords.lat, fallbackCoords.lng, 0, reasonLabel \vert{}\vert{} 'точка'); } else if (statusEl) { const prevTime = state.lastSentTimestamp ? new Date(state.lastSentTimestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : null; statusEl.textContent = prevTime ? `GPS не ответил • актуально на ${prevTime}`
          : 'Не удалось получить GPS (проверь разрешение)';
      }
    },
    { enableHighAccuracy: true, maximumAge: 15000, timeout: 6000 }
  );
}

export function renderAdminLiveMonitor() {
  const el = document.getElementById('admin-live-drivers');
  if (!el) return;
  const activeDrivers = state.driverLocations.filter(d => d.is_online);
  if (activeDrivers.length === 0) {
    el.innerHTML = '<div style="font-size:12px; color:#6b7280;">Пока нет отметок геопозиции водителей.</div>';
    return;
  }
  el.innerHTML = activeDrivers.map(d => {
    const time = new Date(d.updated_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const rad = d.nearby_radius_km || state.nearbyRadiusKm;
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid rgba(128,128,128,0.12);">
        <div>
          <div style="font-weight:600; font-size:13px;">🚚 ${d.driver_name}</div>
          <div style="font-size:11px; color:#059669;">Отметка в ${time} • Радиус ${rad} км</div>
        </div>
        <button type="button" class="wh-btn wh-btn-map" onclick="window.focusPoint(${d.lat},${d.lng})">📍 На карте</button>
      </div>
    `;
  }).join('');
}

export async function loadDriverLocations() {
  const data = await sbRest('driver_locations?select=*');
  state.driverLocations = data || [];

  const ownRow = state.currentUser
    ? state.driverLocations.find(d => Number(d.driver_id) === Number(state.currentUser.telegram_id))
    : null;

  if (ownRow && (state.currentUser?.role === 'driver' || state.currentUser?.role === 'admin')) {
    const dbRad = parseFloat(ownRow.nearby_radius_km);
    if (!isNaN(dbRad) && dbRad >= 1 && dbRad <= 100) {
      state.nearbyRadiusKm = dbRad;
      try {
        localStorage.setItem('driver_nearby_radius_km', String(dbRad));
      } catch (e) {}
    }
  }

  updateDriverRadiusUI();
  driversMapCallback?.();
  renderAdminLiveMonitor();
  hydrateSharedRouteFromDrivers();
}
