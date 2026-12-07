import {
  state, sbRest, haptic, getEffectiveRadiusKm, isDriverOnline, canBroadcastLocation
} from './state.js';
import { esc, formatTime, isValidLatLng } from './utils.js';
import { hydrateSharedRouteFromDrivers, getOwnRoutePayload } from './route.js';

let driversMapCallback = null;
let refreshDriverPopupCallback = null;

export function registerGpsCallbacks({ onRenderDriversOnMap, onRefreshDriverPopup }) {
  driversMapCallback = onRenderDriversOnMap;
  refreshDriverPopupCallback = onRefreshDriverPopup;
}

const RADIUS_KEY = 'driver_nearby_radius_km';
const AUTO_KEY = 'driver_auto_location';
const AUTO_INTERVAL_MS = 20000;

let autoTimer = null;

function saveRadiusLocally(value) {
  try { localStorage.setItem(RADIUS_KEY, String(value)); } catch (e) { /* не критично */ }
}

/** Авто-режим: позиция отправляется сама каждые 20 секунд и при отметке шага. По умолчанию включён. */
export function isAutoLocation() {
  try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch (e) { return true; }
}

function saveAutoLocation(on) {
  try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch (e) { /* не критично */ }
}

const AUTO_TEXT = 'Авто: обновляется каждые 20 сек и при отметке шага';
const MANUAL_TEXT = 'Вручную: обновляется только по кнопке «Обновить»';

/** Запускает или останавливает таймер авто-отправки в зависимости от тумблера и роли. */
function syncAutoTimer() {
  const shouldRun = isAutoLocation() && canBroadcastLocation();
  if (shouldRun && !autoTimer) {
    autoTimer = setInterval(() => {
      // Пока приложение свёрнуто, ничего не отправляем — экономим батарею и трафик.
      if (document.visibilityState !== 'visible') return;
      pingDriverLocation('таймер');
    }, AUTO_INTERVAL_MS);
  } else if (!shouldRun && autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
}

/** Обновляет подписи и видимость тумблеров (вкладка «Заказы» и карта) и таймер. */
export function renderLocationToggles() {
  const on = isAutoLocation();
  const visible = canBroadcastLocation();

  const gpsBtn = document.getElementById('auto-loc-btn');
  if (gpsBtn) {
    gpsBtn.textContent = on ? '🔄 Авто' : '✋ Вручную';
    gpsBtn.className = on ? 'wh-btn wh-btn-map' : 'wh-btn wh-btn-edit';
    gpsBtn.style.display = visible ? 'inline-block' : 'none';
  }

  const mapBtn = document.getElementById('auto-loc-map-btn');
  if (mapBtn) {
    mapBtn.textContent = on ? '🔄 Авто' : '✋ Вручную';
    mapBtn.classList.toggle('active', !on);
    mapBtn.style.display = visible ? '' : 'none';
  }

  syncAutoTimer();
}

export function toggleAutoLocation() {
  const next = !isAutoLocation();
  saveAutoLocation(next);
  renderLocationToggles();
  const statusEl = document.getElementById('gps-status-text');
  if (statusEl) statusEl.textContent = next ? AUTO_TEXT : MANUAL_TEXT;
  // Сразу отправляем позицию при включении, не дожидаясь первых 20 секунд.
  if (next) pingDriverLocation('авто');
}

export function updateDriverRadiusUI() {
  const effectiveRadius = getEffectiveRadiusKm();
  const valEl = document.getElementById('driver-radius-value');
  const customInput = document.getElementById('driver-radius-custom');
  if (valEl) valEl.textContent = `${effectiveRadius} км`;
  if (customInput && document.activeElement !== customInput) customInput.value = effectiveRadius;

  [3, 5, 10, 15, 20].forEach(preset => {
    const btn = document.getElementById(`rad-preset-${preset}`);
    if (!btn) return;
    btn.className = Number(effectiveRadius) === preset ? 'wh-btn wh-btn-map' : 'wh-btn wh-btn-edit';
  });

  renderLocationToggles();
}

async function syncRadiusToSupabase(radiusKm) {
  if (!state.currentUser) return;
  const me = Number(state.currentUser.telegram_id);
  const existing = state.driverLocations.find(d => Number(d.driver_id) === me);
  try {
    if (existing) {
      await sbRest(`driver_locations?driver_id=eq.${me}`, {
        method: 'PATCH',
        body: JSON.stringify({ nearby_radius_km: radiusKm })
      });
      existing.nearby_radius_km = radiusKm;
    } else {
      const row = {
        driver_id: me,
        driver_name: state.currentUser.full_name,
        lat: state.lastKnownCoords?.latitude ?? state.activeRouteStart?.lat ?? 50.4501,
        lng: state.lastKnownCoords?.longitude ?? state.activeRouteStart?.lng ?? 30.5234,
        speed: 0,
        is_online: false,
        nearby_radius_km: radiusKm,
        updated_at: new Date().toISOString()
      };
      await sbRest('driver_locations?on_conflict=driver_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([row])
      });
      state.driverLocations.push(row);
    }
  } catch (err) {
    console.warn('Не удалось синхронизировать радиус в БД:', err);
  }
}

export async function saveAndApplyDriverRadius(radiusKm) {
  const num = parseFloat(radiusKm);
  if (Number.isNaN(num) || num < 1 || num > 100) {
    alert('Укажи радиус от 1 до 100 км.');
    return;
  }
  const rounded = Math.round(num * 10) / 10;
  state.nearbyRadiusKm = rounded;
  saveRadiusLocally(rounded);

  updateDriverRadiusUI();
  await syncRadiusToSupabase(rounded);
  refreshDriverPopupCallback?.();
  haptic('select');
}

async function writeLocationToSupabase(lat, lng, speedMs = 0, reasonLabel = '') {
  if (!state.currentUser || !canBroadcastLocation()) return;
  const statusEl = document.getElementById('gps-status-text');
  const speedKmh = speedMs > 0 ? Math.round(speedMs * 3.6) : 0;
  const nowIso = new Date().toISOString();

  // route_data пишем только если это наш собственный маршрут, иначе чужой маршрут уйдёт в нашу строку.
  const routePayload = getOwnRoutePayload();

  const record = {
    driver_id: Number(state.currentUser.telegram_id),
    driver_name: state.currentUser.full_name,
    lat,
    lng,
    speed: speedKmh,
    is_online: true,
    nearby_radius_km: state.nearbyRadiusKm,
    updated_at: nowIso,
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

    const existing = state.driverLocations.find(d => Number(d.driver_id) === Number(record.driver_id));
    if (existing) Object.assign(existing, record);
    else state.driverLocations.push(record);

    driversMapCallback?.();
    renderAdminLiveMonitor();

    if (statusEl) {
      const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      statusEl.textContent = `Точка обновлена в ${time}${reasonLabel ? ` (${reasonLabel})` : ''}`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Ошибка записи точки: ${err.message}`;
  }
}

export async function pingDriverLocation(reasonLabel = '', fallbackCoords = null) {
  if (!state.currentUser || !canBroadcastLocation()) return;

  // В ручном режиме автоматические отметки пропускаем. «Обновить» (reason = «вручную») работает всегда.
  if (reasonLabel !== 'вручную' && !isAutoLocation()) return;

  const statusEl = document.getElementById('gps-status-text');
  if (statusEl) statusEl.textContent = 'Фиксирую точку...';

  const hasFallback = fallbackCoords && isValidLatLng(fallbackCoords.lat, fallbackCoords.lng);

  if (!navigator.geolocation) {
    if (hasFallback) await writeLocationToSupabase(fallbackCoords.lat, fallbackCoords.lng, 0, reasonLabel || 'точка');
    else if (statusEl) statusEl.textContent = 'Геолокация недоступна на устройстве';
    return;
  }

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      await writeLocationToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed, reasonLabel);
    },
    async () => {
      if (hasFallback) {
        await writeLocationToSupabase(fallbackCoords.lat, fallbackCoords.lng, 0, reasonLabel || 'точка');
      } else if (statusEl) {
        const prevTime = state.lastSentTimestamp
          ? new Date(state.lastSentTimestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
          : null;
        statusEl.textContent = prevTime
          ? `GPS не ответил • актуально на ${prevTime}`
          : 'Не удалось получить GPS (проверь разрешение)';
      }
    },
    { enableHighAccuracy: true, maximumAge: 15000, timeout: 6000 }
  );
}

export function renderAdminLiveMonitor() {
  const el = document.getElementById('admin-live-drivers');
  if (!el) return;
  const online = state.driverLocations.filter(isDriverOnline);
  if (online.length === 0) {
    el.innerHTML = '<div style="font-size:12px; color:#6b7280;">Сейчас нет водителей онлайн (отметка моложе 30 минут).</div>';
    return;
  }
  el.innerHTML = online.map(d => {
    const rad = d.nearby_radius_km || state.nearbyRadiusKm;
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid rgba(128,128,128,0.12);">
        <div>
          <div style="font-weight:600; font-size:13px;">🚚 ${esc(d.driver_name)}</div>
          <div style="font-size:11px; color:#059669;">Отметка в ${esc(formatTime(d.updated_at))} • Радиус ${esc(rad)} км</div>
        </div>
        <button type="button" class="wh-btn wh-btn-map" data-act="focus" data-lat="${esc(d.lat)}" data-lng="${esc(d.lng)}">📍 На карте</button>
      </div>`;
  }).join('');
}

export async function loadDriverLocations() {
  const data = await sbRest('driver_locations?select=*');
  state.driverLocations = data || [];

  const me = state.currentUser ? Number(state.currentUser.telegram_id) : null;
  const ownRow = me !== null ? state.driverLocations.find(d => Number(d.driver_id) === me) : null;

  if (ownRow && canBroadcastLocation()) {
    const dbRad = parseFloat(ownRow.nearby_radius_km);
    if (!Number.isNaN(dbRad) && dbRad >= 1 && dbRad <= 100) {
      state.nearbyRadiusKm = dbRad;
      saveRadiusLocally(dbRad);
    }
  }

  updateDriverRadiusUI();
  driversMapCallback?.();
  renderAdminLiveMonitor();
  hydrateSharedRouteFromDrivers();
}

// Функция, которая вызывается из onclick в HTML
window.toggleAutoLocation = toggleAutoLocation;
