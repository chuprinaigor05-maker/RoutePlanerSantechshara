import { CONFIG } from './config.js';
import { state, tg, todayStr, sbRest } from './state.js';
import { hydrateSharedRouteFromDrivers } from './route.js';

let driversMapCallback = null;
let driverPopupBuilder = null;

export function registerGpsCallbacks({ onRenderDriversOnMap, onBuildDriverPopup }) {
  driversMapCallback = onRenderDriversOnMap;
  driverPopupBuilder = onBuildDriverPopup;
}

export function updateDriverRadiusUI() {
  const valEl = document.getElementById('driver-radius-value');
  const customInput = document.getElementById('driver-radius-custom');
  if (valEl) valEl.textContent = `${state.nearbyRadiusKm} км`;
  if (customInput && document.activeElement !== customInput) {
    customInput.value = state.nearbyRadiusKm;
  }

  [3, 5, 10, 15, 20].forEach(preset => {
    const btn = document.getElementById(`rad-preset-${preset}`);
    if (!btn) return;
    btn.className = Number(state.nearbyRadiusKm) === preset ? 'wh-btn wh-btn-map' : 'wh-btn wh-btn-edit';
  });
}

export function saveAndApplyDriverRadius(radiusKm) {
  const num = parseFloat(radiusKm);
  if (isNaN(num) || num < 1 || num > 100) {
    alert('Укажи радиус от 1 до 100 км.');
    return;
  }
  state.nearbyRadiusKm = Math.round(num * 10) / 10;
  try {
    localStorage.setItem('driver_nearby_radius_km', String(state.nearbyRadiusKm));
  } catch (e) {}

  updateDriverRadiusUI();

  const activeDriver = state.driverLocations.find(d => d.is_online);
  if (activeDriver && state.gmap && state.sharedInfoWindow && driverPopupBuilder) {
    state.sharedInfoWindow.setContent(driverPopupBuilder(activeDriver));
  }
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
}

export function toggleGpsBroadcast() {
  if (!state.currentUser || (state.currentUser.role !== 'driver' && state.currentUser.role !== 'admin')) {
    return;
  }
  if (state.isGpsTracking) stopGpsBroadcast();
  else startGpsBroadcast();
}

async function requestScreenWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      state.wakeLockSentinel = await navigator.wakeLock.request('screen');
    }
  } catch (e) {}
}

function releaseScreenWakeLock() {
  if (state.wakeLockSentinel) {
    state.wakeLockSentinel.release().catch(() => {});
    state.wakeLockSentinel = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.isGpsTracking) {
    requestScreenWakeLock();
    forceSingleGpsRead(true);
  }
});

async function pushCoordsToSupabase(lat, lng, speedMs) {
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
    updated_at: new Date().toISOString(),
    ...(routePayload !== undefined ? { route_data: routePayload } : {})
  };

  try {
    await sbRest('driver_locations?on_conflict=driver_id', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([record])
    });

    state.lastSentTimestamp = Date.now();
    if (statusEl) {
      const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      statusEl.textContent = `В эфире • ${time} (${speedKmh} км/ч)`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Ошибка отправки GPS: ${err.message}`;
  }
}

function forceSingleGpsRead(forcePush = false) {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.lastKnownCoords = pos.coords;
      const now = Date.now();
      const interval = Math.min(CONFIG.GPS_INTERVAL_MS || 10000, 10000);
      if (forcePush || now - state.lastSentTimestamp >= interval - 1000) {
        pushCoordsToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed);
      }
    },
    (err) => {
      const statusEl = document.getElementById('gps-status-text');
      if (statusEl && !state.lastKnownCoords) {
        statusEl.textContent = `Ошибка GPS (${err.code}): проверь геолокацию`;
      }
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
  );
}

function startGpsBroadcast() {
  if (!navigator.geolocation) {
    alert('Геолокация не поддерживается на этом устройстве.');
    return;
  }

  state.isGpsTracking = true;
  state.lastSentTimestamp = 0;
  updateGpsUi();
  requestScreenWakeLock();

  forceSingleGpsRead(true);

  state.gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      state.lastKnownCoords = pos.coords;
      const now = Date.now();
      if (now - state.lastSentTimestamp >= 8000) {
        pushCoordsToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed);
      }
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
  );

  state.gpsBackupTimerId = setInterval(() => {
    if (!state.isGpsTracking) return;
    if (Date.now() - state.lastSentTimestamp >= 11000) {
      forceSingleGpsRead(true);
    }
  }, 12000);
}

async function stopGpsBroadcast() {
  state.isGpsTracking = false;
  if (state.gpsWatchId !== null) {
    navigator.geolocation.clearWatch(state.gpsWatchId);
    state.gpsWatchId = null;
  }
  if (state.gpsBackupTimerId) {
    clearInterval(state.gpsBackupTimerId);
    state.gpsBackupTimerId = null;
  }
  releaseScreenWakeLock();
  updateGpsUi();

  if (state.currentUser) {
    try {
      await sbRest(`driver_locations?driver_id=eq.${state.currentUser.telegram_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_online: false, updated_at: new Date().toISOString() })
      });
    } catch (e) {}
  }
}

function updateGpsUi() {
  const bar = document.getElementById('gps-broadcast-bar');
  const btn = document.getElementById('gps-toggle-btn');
  const statusEl = document.getElementById('gps-status-text');
  if (!bar || !btn) return;

  if (state.isGpsTracking) {
    bar.classList.add('live');
    btn.className = 'wh-btn wh-btn-del';
    btn.style.marginLeft = '0';
    btn.textContent = '⏹️ Стоп';
    statusEl.textContent = 'Получаю спутники GPS...';
  } else {
    bar.classList.remove('live');
    btn.className = 'wh-btn wh-btn-map';
    btn.textContent = '📡 Включить эфир';
    statusEl.textContent = 'Менеджеры не видят машину';
  }
}

export function renderAdminLiveMonitor() {
  const el = document.getElementById('admin-live-drivers');
  if (!el) return;
  const activeDrivers = state.driverLocations.filter(d => d.is_online);
  if (activeDrivers.length === 0) {
    el.innerHTML = '<div style="font-size:12px; color:#6b7280;">Сейчас ни один водитель не транслирует геопозицию.</div>';
    return;
  }
  el.innerHTML = activeDrivers.map(d => {
    const time = new Date(d.updated_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid rgba(128,128,128,0.12);">
        <div>
          <div style="font-weight:600; font-size:13px;">🚚 ${d.driver_name}</div>
          <div style="font-size:11px; color:#059669;">Онлайн (${time}) • ${d.speed || 0} км/ч</div>
        </div>
        <button type="button" class="wh-btn wh-btn-map" onclick="window.focusPoint(${d.lat}, ${d.lng})">📍 На карте</button>
      </div>
    `;
  }).join('');
}

export async function loadDriverLocations() {
  const data = await sbRest('driver_locations?select=*');
  state.driverLocations = data || [];
  driversMapCallback?.();
  renderAdminLiveMonitor();
  hydrateSharedRouteFromDrivers();
}
