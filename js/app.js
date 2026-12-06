import { CONFIG } from './config.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const tg = window.Telegram.WebApp;
tg.ready();
tg.expand();

const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY);

// Состояние приложения
let currentUser = null;
let appUsers = [];
let warehouses = [];
let orders = [];
let requisites = [];
let driverLocations = [];
let selectedWhForOrder = new Set();
let currentTaskMode = 'delivery'; // 'delivery' | 'pickup'
let builtRouteSteps = [];
let activeRouteStart = null;
let activeRouteStats = "";
let activeRouteDate = null;
let pickTarget = null;
const savedRadius = parseFloat(localStorage.getItem('driver_nearby_radius_km'));
let nearbyRadiusKm = (!isNaN(savedRadius) && savedRadius >= 1 && savedRadius <= 100) ? savedRadius : 10;
let activeChatPhoneForModal = "";
let safeGeoTimer = null;

const PICKUP_MARKER = '__WAREHOUSE_PICKUP__';

// Трекинг геопозиции водителя
let isGpsTracking = false;
let gpsWatchId = null;
let gpsBackupTimerId = null;
let lastSentTimestamp = 0;
let lastKnownCoords = null;
let wakeLockSentinel = null;

// Google Maps объекты
let gmap = null;
let geocoder = null;
let trafficLayer = null;
let isTrafficOn = false;
let isHybrid = false;
let sharedInfoWindow = null;
let gWhMarkers = [];
let gDriverMarkers = [];
let gRouteOverlays = [];
let gHighlightOverlays = [];

const todayStr = new Date().toISOString().split('T')[0];

function canManageWarehouses() {
  return currentUser && currentUser.role === 'admin';
}

function isPickupOnlyTask(orderObj) {
  return orderObj && (orderObj.address === PICKUP_MARKER || (orderObj.address && orderObj.address.startsWith('📦 Забор со склада')));
}

function getManagerDisplayName(managerId) {
  if (!managerId) return '';
  const found = appUsers.find(u => Number(u.telegram_id) === Number(managerId));
  return found ? found.full_name : '';
}

// Нормализация украинского номера телефона в формат +380XXXXXXXXX для ссылки t.me/+380...
function normalizeUaPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('0')) {
    return '+38' + digits;
  }
  if (digits.length === 12 && digits.startsWith('380')) {
    return '+' + digits;
  }
  if (digits.length === 9) {
    return '+380' + digits;
  }
  return '+' + digits;
}

window.openTelegramChat = function(rawPhone) {
  const normalized = normalizeUaPhone(rawPhone);
  if (!normalized) {
    alert('Номер телефона не указан');
    return;
  }
  const tgUrl = `https://t.me/${normalized}`;
  if (tg && typeof tg.openTelegramLink === 'function') {
    tg.openTelegramLink(tgUrl);
  } else {
    window.openExternalUrl(tgUrl);
  }
};

async function sbRest(path, options = {}) {
  const url = `${CONFIG.SUPABASE_URL}/rest/v1/${path}`;
  const tgId = currentUser?.telegram_id || tg.initDataUnsafe?.user?.id || '';
  const headers = {
    'apikey': CONFIG.SUPABASE_KEY,
    'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(tgId ? { 'x-telegram-id': String(tgId) } : {}),
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status}: ${errText}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// --- 1. АВТОРИЗАЦИЯ И РОЛИ ПО TELEGRAM ID ---
async function initAuthAndData() {
  const tgUser = tg.initDataUnsafe?.user || { id: 999999999, first_name: "Админ (Тест)", username: "local_admin" };
  const statusBadge = document.getElementById('db-status-badge');

  try {
    const allUsers = await sbRest('app_users?select=*&order=created_at.asc');
    appUsers = allUsers || [];
    let userRecord = appUsers.find(u => Number(u.telegram_id) === Number(tgUser.id));

    if (!userRecord) {
      const isFirstUser = appUsers.length === 0;
      const newRole = isFirstUser ? 'admin' : 'manager';
      const fullName = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || `User ${tgUser.id}`;

      const inserted = await sbRest('app_users', {
        method: 'POST',
        headers: { 'Prefer': 'return=representation' },
        body: JSON.stringify([{
          telegram_id: tgUser.id,
          full_name: fullName,
          username: tgUser.username || '',
          role: newRole
        }])
      });

      userRecord = (inserted && inserted[0]) || { telegram_id: tgUser.id, full_name: fullName, role: newRole, is_active: true };
      appUsers.push(userRecord);
    }

    currentUser = userRecord;
    applyRoleUI();

    await Promise.all([
      loadUsersList(),
      loadWarehouses(),
      loadOrders(),
      loadRequisites(),
      loadDriverLocations()
    ]);

    setupRealtimeSubscriptions();
  } catch (err) {
    console.error('Ошибка инициализации Supabase:', err);
    if (statusBadge) {
      statusBadge.textContent = 'Ошибка БД';
    }
    const listEl = document.getElementById('orders-list');
    if (listEl) {
      listEl.innerHTML = `<div style="padding:12px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca; border-radius:8px; font-size:12px;"><b>Ошибка БД:</b> ${err.message}</div>`;
    }
  }
}

function applyRoleUI() {
  if (!currentUser) return;
  const roleNames = { admin: '👑 Админ', driver: '🚚 Водитель', manager: '💼 Менеджер' };
  document.getElementById('db-status-badge').textContent = roleNames[currentUser.role] || currentUser.role;

  const adminTab = document.getElementById('tab-admin');
  if (adminTab) {
    adminTab.style.display = currentUser.role === 'admin' ? 'flex' : 'none';
  }

  const canBroadcast = currentUser.role === 'driver' || currentUser.role === 'admin';
  const gpsBar = document.getElementById('gps-broadcast-bar');
  if (gpsBar) {
    gpsBar.style.display = canBroadcast ? 'flex' : 'none';
  }

  const radiusCard = document.getElementById('driver-radius-card');
  if (radiusCard) {
    radiusCard.style.display = canBroadcast ? 'block' : 'none';
  }
  updateDriverRadiusUI();

  const whFormToggle = document.getElementById('form-title');
  if (whFormToggle) {
    const whFormCard = whFormToggle.closest('.card');
    if (whFormCard) {
      whFormCard.style.display = canManageWarehouses() ? 'block' : 'none';
    }
  }
}

function populateOrderManagerSelect() {
  const sel = document.getElementById('ord-manager-select');
  if (!sel) return;

  const prevValue = sel.value;
  const managersPool = appUsers.filter(u => u.role === 'manager' || u.role === 'admin');

  const optionsHtml = [
    `<option value="">— Не выбран —</option>`,
    ...managersPool.map(u => {
      const icon = u.role === 'admin' ? '👑' : '💼';
      return `<option value="${u.telegram_id}">${icon} ${u.full_name}</option>`;
    })
  ].join('');

  sel.innerHTML = optionsHtml;

  if (prevValue && [...sel.options].some(o => o.value === prevValue)) {
    sel.value = prevValue;
  } else if (currentUser && (currentUser.role === 'manager' || currentUser.role === 'admin')) {
    const selfId = String(currentUser.telegram_id);
    if ([...sel.options].some(o => o.value === selfId)) {
      sel.value = selfId;
    }
  }
}

// --- 2. REALTIME ПОДПИСКИ SUPABASE ---
function setupRealtimeSubscriptions() {
  try {
    supabase
      .channel('public:all-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => loadOrders())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'warehouses' }, () => loadWarehouses())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'requisites' }, () => loadRequisites())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations' }, () => loadDriverLocations())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'app_users' }, async () => {
        await loadUsersList();
        await loadOrders();
      })
      .subscribe();
  } catch (e) {
    console.warn('Realtime fallback:', e);
  }
}

// --- 3. РЕКВИЗИТЫ ФОП ---
async function loadRequisites() {
  try {
    const data = await sbRest('requisites?select=*&order=id.asc');
    requisites = data || [];
    renderAdminRequisites();
  } catch (e) {
    console.warn('Таблица requisites недоступна:', e);
  }
}

function renderAdminRequisites() {
  const listEl = document.getElementById('admin-requisites-list');
  if (!listEl) return;
  if (requisites.length === 0) {
    listEl.innerHTML = '<div style="font-size:12px; color:#6b7280;">Пока не добавлено ни одного ФОП. Добавь первый выше.</div>';
    return;
  }
  listEl.innerHTML = requisites.map(r => `
    <div style="padding:8px 10px; border:1px solid rgba(128,128,128,0.2); border-radius:10px; margin-bottom:8px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <b style="font-size:13px;">💳 ${r.fop_name}</b>
        <button type="button" class="wh-btn wh-btn-del" style="padding:3px 7px;" onclick="window.deleteRequisite(${r.id})">🗑️</button>
      </div>
      <pre style="margin:6px 0 0; font-family:inherit; font-size:11px; color:#4b5563; white-space:pre-wrap;">${r.details}</pre>
    </div>
  `).join('');
}

window.addRequisite = async function() {
  if (!canManageWarehouses()) return;
  const fopName = document.getElementById('req-fop-name').value.trim();
  const details = document.getElementById('req-fop-details').value.trim();

  if (!fopName || !details) {
    alert('Укажи название ФОП и текст реквизитов!');
    return;
  }

  try {
    await sbRest('requisites', {
      method: 'POST',
      body: JSON.stringify([{ fop_name: fopName, details }])
    });
    document.getElementById('req-fop-name').value = '';
    document.getElementById('req-fop-details').value = '';
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    await loadRequisites();
  } catch (err) {
    alert('Ошибка сохранения реквизитов: ' + err.message);
  }
};

window.deleteRequisite = async function(id) {
  if (!canManageWarehouses()) return;
  if (!confirm('Удалить эти реквизиты ФОП?')) return;
  await sbRest(`requisites?id=eq.${id}`, { method: 'DELETE' });
  await loadRequisites();
};

window.openRequisitesModal = function(clientPhone = '') {
  activeChatPhoneForModal = clientPhone || '';
  const modal = document.getElementById('req-modal');
  const listEl = document.getElementById('req-modal-list');
  const hintEl = document.getElementById('req-modal-hint');

  if (requisites.length === 0) {
    listEl.innerHTML = '<div style="padding:14px; text-align:center; color:#6b7280; font-size:13px;">Реквизиты ФОП ещё не заполнены. Администратор может добавить их во вкладке «👑 Админ».</div>';
  } else {
    hintEl.textContent = activeChatPhoneForModal
      ? `Нажми на нужный ФОП — реквизиты скопируются и откроется чат Telegram (${normalizeUaPhone(activeChatPhoneForModal)}):`
      : 'Нажми на нужный ФОП, чтобы скопировать реквизиты в буфер обмена:';

    listEl.innerHTML = requisites.map(r => `
      <div onclick="window.selectAndCopyRequisite(${r.id})" style="padding:10px 12px; border:1px solid #d1d5db; border-radius:12px; margin-bottom:8px; cursor:pointer; background:rgba(37,99,235,0.04);">
        <div style="font-weight:700; font-size:14px; color:#2563eb; margin-bottom:4px;">💳 ${r.fop_name}</div>
        <pre style="margin:0; font-family:inherit; font-size:12px; white-space:pre-wrap; line-height:1.35;">${r.details}</pre>
      </div>
    `).join('');
  }

  modal.style.display = 'flex';
};

window.closeRequisitesModal = function() {
  document.getElementById('req-modal').style.display = 'none';
};

window.selectAndCopyRequisite = function(reqId) {
  const req = requisites.find(r => Number(r.id) === Number(reqId));
  if (!req) return;

  const afterCopy = () => {
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    const phoneToOpen = activeChatPhoneForModal;
    window.closeRequisitesModal();
    if (phoneToOpen) {
      window.openTelegramChat(phoneToOpen);
    } else {
      alert(`Реквизиты «${req.fop_name}» скопированы!`);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(req.details).then(afterCopy).catch(afterCopy);
  } else {
    afterCopy();
  }
};

// --- 4. ИНИЦИАЛИЗАЦИЯ GOOGLE MAPS ---
function createGoogleMapInstance() {
  if (gmap) return;
  if (!window.google || !window.google.maps) return;
  const mapEl = document.getElementById('map');
  if (!mapEl) return;

  gmap = new google.maps.Map(mapEl, {
    center: { lat: 50.4501, lng: 30.5234 },
    zoom: 11,
    disableDefaultUI: true,
    zoomControl: false,
    clickableIcons: false,
    gestureHandling: 'greedy'
  });

  geocoder = new google.maps.Geocoder();
  trafficLayer = new google.maps.TrafficLayer();
  sharedInfoWindow = new google.maps.InfoWindow();

  sharedInfoWindow.addListener('closeclick', () => {
    clearHighlightOverlays();
  });

  gmap.addListener('click', function(e) {
    if (!pickTarget) {
      sharedInfoWindow.close();
      clearHighlightOverlays();
      return;
    }
    const lat = e.latLng.lat().toFixed(6);
    const lng = e.latLng.lng().toFixed(6);

    if (pickTarget === 'warehouse') {
      document.getElementById('wh-coords').value = `${lat}, ${lng}`;
    } else if (pickTarget === 'order') {
      document.getElementById('ord-lat').value = lat;
      document.getElementById('ord-lng').value = lng;
      document.getElementById('geo-suggestions').classList.remove('open');
      document.getElementById('ord-coords-status').innerHTML = `<span style="color:#059669;font-weight:600;">✅ Точка выбрана: ${lat}, ${lng}</span>`;
      if (!document.getElementById('ord-address').value.trim()) {
        document.getElementById('ord-address').value = `Точка на карте (${lat}, ${lng})`;
      }
    }

    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    window.cancelPickMode();
  });

  renderWarehousesOnMap();
  renderDriversOnMap();
  if (activeRouteStart && builtRouteSteps.length > 0) {
    drawRouteOnMapAndList(activeRouteStart, builtRouteSteps, false);
  }
}

window.initGoogleMap = function() {
  createGoogleMapInstance();
};

if (window.google && window.google.maps) {
  createGoogleMapInstance();
} else {
  const sdkWaiter = setInterval(() => {
    if (window.google && window.google.maps) {
      clearInterval(sdkWaiter);
      createGoogleMapInstance();
    }
  }, 300);
}

// --- 5. СИНХРОНИЗАЦИЯ МАРШРУТА С ОБЛАКОМ ---
async function syncRouteToCloud() {
  if (!currentUser) return;
  const routePayload = builtRouteSteps.length > 0
    ? {
        date: todayStr,
        start: activeRouteStart,
        steps: builtRouteSteps,
        stats: activeRouteStats,
        updatedAt: new Date().toISOString()
      }
    : null;

  try {
    const existing = driverLocations.find(d => Number(d.driver_id) === Number(currentUser.telegram_id));
    if (existing) {
      await sbRest(`driver_locations?driver_id=eq.${currentUser.telegram_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ route_data: routePayload })
      });
    } else if (activeRouteStart) {
      await sbRest('driver_locations?on_conflict=driver_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{
          driver_id: currentUser.telegram_id,
          driver_name: currentUser.full_name,
          lat: lastKnownCoords ? lastKnownCoords.latitude : activeRouteStart.lat,
          lng: lastKnownCoords ? lastKnownCoords.longitude : activeRouteStart.lng,
          speed: 0,
          is_online: isGpsTracking,
          route_data: routePayload,
          updated_at: new Date().toISOString()
        }])
      });
    }
  } catch (err) {
    console.warn('Не удалось синхронизировать маршрут:', err);
  }
}

function hydrateSharedRouteFromDrivers() {
  const driverWithRoute = driverLocations.find(
    d => d.route_data && d.route_data.date === todayStr && Array.isArray(d.route_data.steps) && d.route_data.steps.length > 0
  );

  if (driverWithRoute) {
    const rd = driverWithRoute.route_data;
    builtRouteSteps = rd.steps;
    activeRouteStart = rd.start || CONFIG.DEFAULT_START;
    activeRouteStats = rd.stats || '';
    activeRouteDate = rd.date;

    if (activeRouteStats) {
      document.getElementById('route-stats-inline').textContent = activeRouteStats;
      document.getElementById('map-route-stats').textContent = activeRouteStats;
    }
    document.getElementById('route-summary-bar').classList.add('active');
    document.getElementById('route-result-container').style.display = 'block';
    renderRouteStepsList();
    drawRouteOnMapAndList(activeRouteStart, builtRouteSteps, false);
  } else if (activeRouteDate === todayStr) {
    builtRouteSteps = [];
    activeRouteStart = null;
    activeRouteStats = '';
    clearRouteOverlays();
    document.getElementById('route-result-container').style.display = 'none';
    document.getElementById('route-summary-bar').classList.remove('active');
  }
}

// --- 6. ПОПУТНЫЕ СКЛАДЫ ПО ПУТИ ВОДИТЕЛЯ И НАСТРОЙКА РАДИУСА ---
function updateDriverRadiusUI() {
  const valEl = document.getElementById('driver-radius-value');
  const customInput = document.getElementById('driver-radius-custom');
  if (valEl) valEl.textContent = `${nearbyRadiusKm} км`;
  if (customInput && document.activeElement !== customInput) {
    customInput.value = nearbyRadiusKm;
  }

  [3, 5, 10, 15, 20].forEach(preset => {
    const btn = document.getElementById(`rad-preset-${preset}`);
    if (!btn) return;
    btn.className = Number(nearbyRadiusKm) === preset ? 'wh-btn wh-btn-map' : 'wh-btn wh-btn-edit';
  });
}

function saveAndApplyDriverRadius(radiusKm) {
  const num = parseFloat(radiusKm);
  if (isNaN(num) || num < 1 || num > 100) {
    alert('Укажи радиус от 1 до 100 км.');
    return;
  }
  nearbyRadiusKm = Math.round(num * 10) / 10;
  try {
    localStorage.setItem('driver_nearby_radius_km', String(nearbyRadiusKm));
  } catch (e) {}

  updateDriverRadiusUI();

  const activeDriver = driverLocations.find(d => d.is_online);
  if (activeDriver && gmap && sharedInfoWindow) {
    sharedInfoWindow.setContent(buildDriverPopupHtml(activeDriver));
  }
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
}

window.setDriverRadiusPreset = function(radiusKm) {
  saveAndApplyDriverRadius(radiusKm);
};

window.applyCustomDriverRadius = function() {
  const input = document.getElementById('driver-radius-custom');
  if (!input) return;
  saveAndApplyDriverRadius(input.value);
};

function getNextTargetForDriver(driverLat, driverLng) {
  const nextStep = builtRouteSteps.find(st => !st.done && st.type !== 'finish');
  if (nextStep) {
    return { lat: nextStep.lat, lng: nextStep.lng, title: nextStep.title };
  }

  const activeDeliveries = orders.filter(o => o.status !== 'delivered' && !isPickupOnlyTask(o));
  if (activeDeliveries.length === 0) return null;

  let nearest = null;
  let minDist = Infinity;
  activeDeliveries.forEach(o => {
    const d = haversineDist(driverLat, driverLng, o.lat, o.lng);
    if (d < minDist) {
      minDist = d;
      nearest = { lat: o.lat, lng: o.lng, title: o.address };
    }
  });
  return nearest;
}

function findEnRouteWarehouses(driverLat, driverLng, radiusKm = 10) {
  const nextTarget = getNextTargetForDriver(driverLat, driverLng);
  const directDistToTarget = nextTarget
    ? haversineDist(driverLat, driverLng, nextTarget.lat, nextTarget.lng)
    : 0;

  const candidates = warehouses.map(w => {
    const distFromDriver = haversineDist(driverLat, driverLng, w.lat, w.lng);
    if (distFromDriver > radiusKm) return null;

    let detourKm = 0;
    let isOnTheWay = true;

    if (nextTarget && directDistToTarget > 0.5) {
      const distWhToTarget = haversineDist(w.lat, w.lng, nextTarget.lat, nextTarget.lng);
      detourKm = Math.max(0, distFromDriver + distWhToTarget - directDistToTarget);
      const maxAllowedDetour = Math.max(3.5, radiusKm * 0.6);
      if (detourKm > maxAllowedDetour) {
        isOnTheWay = false;
      }
    }

    if (!isOnTheWay) return null;
    const score = nextTarget ? (detourKm * 1.5 + distFromDriver * 0.5) : distFromDriver;

    return { ...w, distFromDriver, detourKm, score };
  }).filter(Boolean);

  candidates.sort((a, b) => a.score - b.score);
  return { list: candidates, nextTarget };
}

function clearHighlightOverlays() {
  gHighlightOverlays.forEach(o => o.setMap(null));
  gHighlightOverlays = [];
}

function drawDriverRadiusAndHighlights(driver, radiusKm, matchedWarehouses, nextTarget) {
  clearHighlightOverlays();
  if (!gmap) return;

  const center = { lat: driver.lat, lng: driver.lng };

  const circle = new google.maps.Circle({
    strokeColor: '#2563eb',
    strokeOpacity: 0.45,
    strokeWeight: 1.5,
    fillColor: '#2563eb',
    fillOpacity: 0.08,
    map: gmap,
    center,
    radius: radiusKm * 1000,
    clickable: false
  });
  gHighlightOverlays.push(circle);

  if (nextTarget) {
    const targetLine = new google.maps.Polyline({
      path: [center, { lat: nextTarget.lat, lng: nextTarget.lng }],
      geodesic: true,
      strokeColor: '#10b981',
      strokeOpacity: 0.65,
      strokeWeight: 3,
      map: gmap,
      clickable: false
    });
    gHighlightOverlays.push(targetLine);
  }

  matchedWarehouses.forEach(w => {
    const ring = new google.maps.Marker({
      position: { lat: w.lat, lng: w.lng },
      map: gmap,
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 12,
        fillColor: '#f59e0b',
        fillOpacity: 0.35,
        strokeColor: '#d97706',
        strokeWeight: 2
      },
      clickable: false,
      zIndex: 850
    });
    gHighlightOverlays.push(ring);
  });
}

function buildDriverPopupHtml(driver) {
  const updatedTime = new Date(driver.updated_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const { list, nextTarget } = findEnRouteWarehouses(driver.lat, driver.lng, nearbyRadiusKm);

  drawDriverRadiusAndHighlights(driver, nearbyRadiusKm, list, nextTarget);

  const targetBlock = nextTarget
    ? `<div style="font-size:11px; color:#059669 !important; background:#10b98115; padding:4px 7px; border-radius:6px; margin-top:5px;">🎯 Следующая точка: <b style="color:#059669 !important;">${nextTarget.title}</b></div>`
    : `<div style="font-size:11px; color:#6b7280 !important; margin-top:4px;">Активных точек маршрута пока нет — показаны все базы рядом</div>`;

  const listHtml = list.length > 0
    ? list.map(w => {
        const detourText = nextTarget
          ? (w.detourKm < 0.7 ? 'прямо по пути' : `крюк +${w.detourKm.toFixed(1)} км`)
          : `${w.distFromDriver.toFixed(1)} км от машины`;
        return `
          <div style="padding:6px 0; border-bottom:1px solid #e5e7eb; display:flex; justify-content:space-between; align-items:center; gap:6px;">
            <div style="flex:1; min-width:0;">
              <div style="font-weight:600; font-size:12px; color:#111827 !important; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">🏭 ${w.name}</div>
              <div style="font-size:11px; color:#4b5563 !important;">${w.distFromDriver.toFixed(1)} км • <span style="color:#d97706 !important; font-weight:600;">${detourText}</span></div>
            </div>
            <button type="button" onclick="window.createOrderFromEnRouteWarehouse(${w.id})" style="padding:4px 7px; border:none; border-radius:6px; background:#2563eb; color:#fff !important; font-size:11px; font-weight:600; cursor:pointer; white-space:nowrap;">+ Заказ</button>
          </div>
        `;
      }).join('')
    : `<div style="font-size:12px; color:#6b7280 !important; padding:8px 0;">В радиусе ${nearbyRadiusKm} км по пути складов нет. Увеличь радиус в настройках водителя.</div>`;

  return `
    <div style="color:#111827 !important; font-size:13px; width:265px; max-width:78vw;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <b style="color:#111827 !important;">🚚 ${driver.driver_name}</b>
        <span style="font-size:11px; color:#059669 !important; font-weight:600;">${driver.speed || 0} км/ч</span>
      </div>
      <div style="font-size:11px; color:#6b7280 !important;">Обновлено в ${updatedTime}</div>
      ${targetBlock}

      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; padding-top:6px; border-top:1px solid #e5e7eb;">
        <span style="font-size:11px; font-weight:700; color:#374151 !important;">Склады по пути (${list.length}):</span>
        <div style="display:flex; gap:4px;">
          <button type="button" onclick="window.setDriverSearchRadius(${driver.driver_id}, 5)" style="padding:2px 7px; border-radius:5px; border:1px solid #2563eb; font-size:11px; font-weight:600; cursor:pointer; background:${nearbyRadiusKm === 5 ? '#2563eb' : '#fff'}; color:${nearbyRadiusKm === 5 ? '#fff' : '#2563eb'} !important;">5 км</button>
          <button type="button" onclick="window.setDriverSearchRadius(${driver.driver_id}, 10)" style="padding:2px 7px; border-radius:5px; border:1px solid #2563eb; font-size:11px; font-weight:600; cursor:pointer; background:${nearbyRadiusKm === 10 ? '#2563eb' : '#fff'}; color:${nearbyRadiusKm === 10 ? '#fff' : '#2563eb'} !important;">10 км</button>
        </div>
      </div>

      <div style="max-height:175px; overflow-y:auto; margin-top:4px;">
        ${listHtml}
      </div>
    </div>
  `;
}

window.setDriverSearchRadius = function(driverId, radiusKm) {
  saveAndApplyDriverRadius(radiusKm);
};

window.createOrderFromEnRouteWarehouse = function(warehouseId) {
  window.setTaskMode('delivery');
  selectedWhForOrder.clear();
  selectedWhForOrder.add(Number(warehouseId));
  sharedInfoWindow.close();
  clearHighlightOverlays();
  window.renderOrderWarehouseChips();
  window.switchTab('orders');
  const scrollArea = document.getElementById('orders-scroll');
  if (scrollArea) scrollArea.scrollTo({ top: 0, behavior: 'smooth' });
  const addrInput = document.getElementById('ord-address');
  if (addrInput) addrInput.focus();
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
};

// --- 7. ЖИВАЯ ТРАНСЛЯЦИЯ ГЕОПОЗИЦИИ ВОДИТЕЛЯ ---
window.toggleGpsBroadcast = function() {
  if (!currentUser || (currentUser.role !== 'driver' && currentUser.role !== 'admin')) {
    return;
  }
  if (isGpsTracking) stopGpsBroadcast();
  else startGpsBroadcast();
};

async function requestScreenWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    }
  } catch (e) {}
}

function releaseScreenWakeLock() {
  if (wakeLockSentinel) {
    wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isGpsTracking) {
    requestScreenWakeLock();
    forceSingleGpsRead(true);
  }
});

async function pushCoordsToSupabase(lat, lng, speedMs) {
  if (!currentUser) return;
  const statusEl = document.getElementById('gps-status-text');
  const speedKmh = speedMs && speedMs > 0 ? Math.round(speedMs * 3.6) : 0;

  const routePayload = builtRouteSteps.length > 0
    ? {
        date: todayStr,
        start: activeRouteStart,
        steps: builtRouteSteps,
        stats: activeRouteStats,
        updatedAt: new Date().toISOString()
      }
    : undefined;

  const record = {
    driver_id: currentUser.telegram_id,
    driver_name: currentUser.full_name,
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

    lastSentTimestamp = Date.now();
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
      lastKnownCoords = pos.coords;
      const now = Date.now();
      const interval = Math.min(CONFIG.GPS_INTERVAL_MS || 10000, 10000);
      if (forcePush || now - lastSentTimestamp >= interval - 1000) {
        pushCoordsToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed);
      }
    },
    (err) => {
      const statusEl = document.getElementById('gps-status-text');
      if (statusEl && !lastKnownCoords) {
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

  isGpsTracking = true;
  lastSentTimestamp = 0;
  updateGpsUi();
  requestScreenWakeLock();

  forceSingleGpsRead(true);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      lastKnownCoords = pos.coords;
      const now = Date.now();
      if (now - lastSentTimestamp >= 8000) {
        pushCoordsToSupabase(pos.coords.latitude, pos.coords.longitude, pos.coords.speed);
      }
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
  );

  gpsBackupTimerId = setInterval(() => {
    if (!isGpsTracking) return;
    if (Date.now() - lastSentTimestamp >= 11000) {
      forceSingleGpsRead(true);
    }
  }, 12000);
}

async function stopGpsBroadcast() {
  isGpsTracking = false;
  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  if (gpsBackupTimerId) {
    clearInterval(gpsBackupTimerId);
    gpsBackupTimerId = null;
  }
  releaseScreenWakeLock();
  updateGpsUi();

  if (currentUser) {
    try {
      await sbRest(`driver_locations?driver_id=eq.${currentUser.telegram_id}`, {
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

  if (isGpsTracking) {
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

async function loadDriverLocations() {
  const data = await sbRest('driver_locations?select=*');
  driverLocations = data || [];
  renderDriversOnMap();
  renderAdminLiveMonitor();
  hydrateSharedRouteFromDrivers();
}

function renderDriversOnMap() {
  if (!gmap) return;
  gDriverMarkers.forEach(m => m.setMap(null));
  gDriverMarkers = [];

  driverLocations.forEach(d => {
    if (!d.is_online) return;
    const marker = new google.maps.Marker({
      position: { lat: d.lat, lng: d.lng },
      map: gmap,
      title: `🚚 ${d.driver_name} — нажми, чтобы увидеть склады по пути`,
      label: { text: '🚚', fontSize: '22px' },
      zIndex: 999
    });
    marker.addListener('click', () => {
      sharedInfoWindow.setContent(buildDriverPopupHtml(d));
      sharedInfoWindow.open(gmap, marker);
    });
    gDriverMarkers.push(marker);
  });
}

// --- 8. РАБОТА СО СКЛАДАМИ В SUPABASE ---
async function loadWarehouses() {
  const data = await sbRest('warehouses?select=*&order=id.asc');
  warehouses = data || [];
  const countEl = document.getElementById('wh-count-tab');
  if (countEl) countEl.textContent = warehouses.length;
  window.renderWarehousesList();
  renderWarehousesOnMap();
  window.renderOrderWarehouseChips();
  populateStartSelect();
}

function renderWarehousesOnMap() {
  if (!gmap) return;
  gWhMarkers.forEach(m => m.setMap(null));
  gWhMarkers = [];

  warehouses.forEach(w => {
    const marker = new google.maps.Marker({
      position: { lat: w.lat, lng: w.lng },
      map: gmap,
      title: w.name,
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 7,
        fillColor: '#2563eb',
        fillOpacity: 0.9,
        strokeColor: '#ffffff',
        strokeWeight: 2
      }
    });

    const safeWhPhone = normalizeUaPhone(w.phone).replace(/'/g, "\\'");
    const popupHtml = `
      <div style="color:#111827 !important; font-size:13px; max-width:235px; line-height:1.35;">
        <div style="font-weight:700; color:#111827 !important;">🏭 ${w.name}</div>
        ${w.note ? `<div style="color:#b45309 !important; font-weight:600; margin-top:3px;">🔑 ${w.note}</div>` : ''}
        ${w.phone ? `<div style="margin-top:4px; color:#111827 !important;">📞 <span style="user-select:all;-webkit-user-select:all;font-weight:600;color:#111827 !important;">${w.phone}</span> ${safeWhPhone ? `<button type="button" onclick="window.openTelegramChat('${safeWhPhone}')" style="margin-left:4px;padding:2px 6px;border:none;border-radius:5px;background:#0ea5e9;color:#fff !important;font-size:11px;cursor:pointer;">✈️</button>` : ''}</div>` : ''}
        <button type="button" onclick="window.openExternalNav(${w.lat}, ${w.lng})" style="margin-top:7px;padding:5px 9px;border:none;border-radius:6px;background:#2563eb;color:#fff !important;font-size:12px;font-weight:600;cursor:pointer;">🧭 Поехать</button>
      </div>
    `;
    marker.addListener('click', () => {
      clearHighlightOverlays();
      sharedInfoWindow.setContent(popupHtml);
      sharedInfoWindow.open(gmap, marker);
    });
    gWhMarkers.push(marker);
  });
}

window.renderWarehousesList = function() {
  const query = (document.getElementById('wh-search')?.value || '').toLowerCase().trim();
  const listEl = document.getElementById('warehouses-list');
  if (!listEl) return;

  const isAdmin = canManageWarehouses();

  const filtered = warehouses.filter(w =>
    w.name.toLowerCase().includes(query) ||
    (w.phone && w.phone.toLowerCase().includes(query)) ||
    (w.note && w.note.toLowerCase().includes(query))
  );

  const readOnlyNotice = !isAdmin
    ? `<div style="font-size:12px; color:#6b7280; background:rgba(128,128,128,0.08); padding:8px 12px; border-radius:8px; margin-bottom:10px;">🔒 База складов в режиме просмотра (редактирование доступно только администратору)</div>`
    : '';

  if (filtered.length === 0) {
    listEl.innerHTML = readOnlyNotice + '<div style="text-align:center; color:#888; font-size:13px; padding:20px;">Склады не найдены.</div>';
    return;
  }

  listEl.innerHTML = readOnlyNotice + filtered.map(w => {
    const safePhone = (w.phone || '').replace(/'/g, "\\'");
    const adminBtns = isAdmin
      ? `
        <button type="button" class="wh-btn wh-btn-edit" onclick="window.editWarehouse(${w.id})">✏️ Изм.</button>
        <button type="button" class="wh-btn wh-btn-del" onclick="window.deleteWarehouse(${w.id})">🗑️</button>
      `
      : '';

    return `
      <div class="wh-item">
        <div class="wh-header">
          <div class="wh-name">🏭 ${w.name}</div>
        </div>
        ${w.note ? `<div class="wh-note-badge">🔑 ${w.note}</div>` : ''}
        ${w.phone ? `
          <div class="wh-phone-row">
            <span class="wh-phone-text">📞 ${w.phone}</span>
            <button type="button" class="wh-copy-btn" onclick="window.copyText('${safePhone}', this)">📋 Копировать</button>
          </div>
        ` : ''}
        <div class="wh-meta">🌐 ${w.lat}, ${w.lng}</div>
        <div class="wh-actions">
          <button type="button" class="wh-btn wh-btn-map" onclick="window.focusPoint(${w.lat}, ${w.lng})">📍 Карта</button>
          <button type="button" class="wh-btn wh-btn-nav" onclick="window.openExternalNav(${w.lat}, ${w.lng})">🧭 Ехать</button>
          ${adminBtns}
        </div>
      </div>
    `;
  }).join('');
};

window.saveWarehouse = async function() {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: изменять список складов может только администратор.');
    return;
  }

  const editId = document.getElementById('wh-edit-id').value;
  const name = document.getElementById('wh-name').value.trim();
  const phone = document.getElementById('wh-phone').value.trim();
  const coordsRaw = document.getElementById('wh-coords').value.trim();
  const note = document.getElementById('wh-note').value.trim();

  if (!name || !coordsRaw) {
    alert('Укажи название склада и координаты!');
    return;
  }
  const parts = coordsRaw.split(',').map(s => parseFloat(s.trim()));
  if (parts.length !== 2 || isNaN(parts[0]) || isNaN(parts[1])) {
    alert('Неверный формат координат.');
    return;
  }

  try {
    if (editId) {
      await sbRest(`warehouses?id=eq.${editId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, phone, lat: parts[0], lng: parts[1], note })
      });
    } else {
      await sbRest('warehouses', {
        method: 'POST',
        body: JSON.stringify([{ name, phone, lat: parts[0], lng: parts[1], note }])
      });
    }

    window.resetWhForm();
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка сохранения склада: ' + err.message);
  }
};

window.editWarehouse = function(id) {
  if (!canManageWarehouses()) return;
  const w = warehouses.find(item => Number(item.id) === Number(id));
  if (!w) return;
  document.getElementById('wh-edit-id').value = w.id;
  document.getElementById('wh-name').value = w.name || '';
  document.getElementById('wh-phone').value = w.phone || '';
  document.getElementById('wh-coords').value = `${w.lat}, ${w.lng}`;
  document.getElementById('wh-note').value = w.note || '';
  document.getElementById('form-title').textContent = `✏️ Редактировать: ${w.name}`;
  document.getElementById('save-wh-btn').textContent = 'Сохранить изменения';
  document.getElementById('cancel-edit-btn').style.display = 'inline-flex';
  window.toggleAddForm(true);
  document.getElementById('warehouses-scroll').scrollTo({ top: 0, behavior: 'smooth' });
};

window.deleteWarehouse = async function(id) {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: удалять склады может только администратор.');
    return;
  }
  if (!confirm('Удалить этот склад из общей базы?')) return;
  try {
    await sbRest(`warehouses?id=eq.${id}`, { method: 'DELETE' });
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка удаления склада: ' + err.message);
  }
};

// --- 9. ПЕРЕКЛЮЧЕНИЕ РЕЖИМА (ДОСТАВКА / ЗАБОР СО СКЛАДА) И ЗАКАЗЫ В SUPABASE ---
window.setTaskMode = function(mode) {
  currentTaskMode = mode === 'pickup' ? 'pickup' : 'delivery';
  const delBtn = document.getElementById('mode-delivery-btn');
  const pickBtn = document.getElementById('mode-pickup-btn');
  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');

  if (currentTaskMode === 'pickup') {
    delBtn.className = 'btn btn-outline';
    pickBtn.className = 'btn btn-primary';
    addrGroup.style.display = 'none';
    if (phoneGroup) phoneGroup.style.display = 'none';
    noteLabel.textContent = 'Примечание (на какой заказ / накладная № / куда везти)';
    noteInput.placeholder = 'Например: На завтра для Ирпеня, накл. №541';
    whLabel.textContent = 'Выберите склады поставщиков для забора:';
    submitBtn.textContent = 'Добавить забор со склада в маршрут';
  } else {
    delBtn.className = 'btn btn-primary';
    pickBtn.className = 'btn btn-outline';
    addrGroup.style.display = 'block';
    if (phoneGroup) phoneGroup.style.display = 'block';
    noteLabel.textContent = 'Комментарий / № заказа / сумма';
    noteInput.placeholder = 'Заказ №4521, сумма 4200 грн, этаж, код';
    whLabel.textContent = 'С каких складов нужно собрать товар?';
    submitBtn.textContent = 'Добавить заказ в базу';
  }
};

async function loadOrders() {
  const data = await sbRest(`orders?delivery_date=eq.${todayStr}&select=*&order=created_at.asc`);
  orders = data || [];
  document.getElementById('orders-count').textContent = `Задач: ${orders.length}`;
  document.getElementById('ord-list-count').textContent = orders.length;
  document.getElementById('clear-orders-btn').style.display = orders.length > 0 ? 'inline-flex' : 'none';
  document.getElementById('build-route-block').style.display = orders.length > 0 ? 'block' : 'none';

  const listEl = document.getElementById('orders-list');
  if (orders.length === 0) {
    listEl.innerHTML = '<div style="text-align:center; color:#888; font-size:13px; padding:16px;">Задач на сегодня пока нет. Добавь заказ или забор со склада выше.</div>';
    return;
  }

  listEl.innerHTML = orders.map((o, idx) => {
    const whObjects = (o.warehouse_ids || [])
      .map(whId => warehouses.find(w => Number(w.id) === Number(whId)))
      .filter(Boolean);

    const whTags = whObjects.map(wh => `<span class="order-wh-tag">🏭 ${wh.name}</span>`).join('');
    const isPickup = isPickupOnlyTask(o);
    const isDelivered = o.status === 'delivered';
    const normPhone = normalizeUaPhone(o.client_phone);
    const safePhone = normPhone.replace(/'/g, "\\'");
    const managerName = getManagerDisplayName(o.manager_id);

    const titleText = isPickup
      ? `📦 Забор со склада (на завтра)${whObjects.length === 1 ? `: ${whObjects[0].name}` : ''}`
      : o.address;

    const managerBadgeHtml = managerName
      ? `<div style="font-size:11px; color:#2563eb; font-weight:600; margin-top:3px;">💼 Менеджер: ${managerName}</div>`
      : '';

    const phoneActionsHtml = (!isPickup && normPhone)
      ? `
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
          <button type="button" class="wh-btn wh-btn-map" style="padding:4px 8px; font-size:11px;" onclick="window.openTelegramChat('${safePhone}')">✈️ Telegram (${normPhone})</button>
          <button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" onclick="window.openRequisitesModal('${safePhone}')">💳 Реквизиты</button>
        </div>
      `
      : '';

    return `
      <div class="order-item ${isDelivered ? 'delivered' : ''}">
        <div class="order-top">
          <div class="order-title">${idx + 1}. ${titleText}</div>
          <div style="display:flex; gap:4px;">
            <button type="button" class="wh-btn ${isDelivered ? 'wh-btn-edit' : 'wh-btn-map'}" style="padding:4px 8px;" onclick="window.toggleOrderDelivered(${o.id}, '${o.status}')">${isDelivered ? '↩️' : '✅'}</button>
            <button type="button" class="wh-btn wh-btn-del" style="padding:4px 8px;" onclick="window.deleteOrder(${o.id})">✕</button>
          </div>
        </div>
        ${managerBadgeHtml}
        ${o.note ? `<div style="font-size:12px; color:#6b7280; margin-top:3px;">💬 ${o.note}</div>` : ''}
        ${phoneActionsHtml}
        <div class="order-wh-tags">
          ${whTags || '<span class="order-wh-tag ready">✅ Товар уже в машине</span>'}
        </div>
      </div>
    `;
  }).join('');
}

window.addOrder = async function() {
  const note = document.getElementById('ord-note').value.trim();
  const managerRaw = document.getElementById('ord-manager-select')?.value || '';
  const managerId = managerRaw ? parseInt(managerRaw, 10) : null;

  if (currentTaskMode === 'pickup') {
    if (selectedWhForOrder.size === 0) {
      alert('Выбери хотя бы один склад из списка выше!');
      return;
    }

    const firstWhId = Array.from(selectedWhForOrder)[0];
    const firstWh = warehouses.find(w => Number(w.id) === Number(firstWhId));

    await sbRest('orders', {
      method: 'POST',
      body: JSON.stringify([{
        delivery_date: todayStr,
        address: PICKUP_MARKER,
        client_phone: '',
        lat: firstWh ? firstWh.lat : CONFIG.DEFAULT_START.lat,
        lng: firstWh ? firstWh.lng : CONFIG.DEFAULT_START.lng,
        note: note || 'Забор товара на другой день',
        warehouse_ids: Array.from(selectedWhForOrder),
        status: 'new',
        manager_id: managerId,
        created_by: currentUser?.telegram_id || null
      }])
    });

    document.getElementById('ord-note').value = '';
    document.getElementById('ord-wh-filter').value = '';
    selectedWhForOrder.clear();

    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    window.renderOrderWarehouseChips();
    await loadOrders();
    return;
  }

  const address = document.getElementById('ord-address').value.trim();
  const rawPhone = document.getElementById('ord-phone').value.trim();
  let lat = parseFloat(document.getElementById('ord-lat').value);
  let lng = parseFloat(document.getElementById('ord-lng').value);

  if (!address) {
    alert('Укажи адрес клиента!');
    return;
  }

  if (isNaN(lat) || isNaN(lng)) {
    await window.geocodeClientAddress(true);
    lat = parseFloat(document.getElementById('ord-lat').value);
    lng = parseFloat(document.getElementById('ord-lng').value);
    if (isNaN(lat) || isNaN(lng)) {
      alert('Не удалось определить координаты адреса. Нажми кнопку 📍 и укажи точку на карте.');
      return;
    }
  }

  const finalAddress = document.getElementById('ord-address').value.trim();
  const normalizedPhone = normalizeUaPhone(rawPhone);

  await sbRest('orders', {
    method: 'POST',
    body: JSON.stringify([{
      delivery_date: todayStr,
      address: finalAddress,
      client_phone: normalizedPhone,
      lat,
      lng,
      note,
      warehouse_ids: Array.from(selectedWhForOrder),
      status: 'new',
      manager_id: managerId,
      created_by: currentUser?.telegram_id || null
    }])
  });

  document.getElementById('ord-address').value = '';
  document.getElementById('ord-phone').value = '';
  document.getElementById('ord-note').value = '';
  document.getElementById('ord-lat').value = '';
  document.getElementById('ord-lng').value = '';
  document.getElementById('ord-wh-filter').value = '';
  document.getElementById('geo-suggestions').classList.remove('open');
  document.getElementById('ord-coords-status').textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
  selectedWhForOrder.clear();

  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  window.renderOrderWarehouseChips();
  await loadOrders();
};

window.toggleOrderDelivered = async function(id, currentStatus) {
  const nextStatus = currentStatus === 'delivered' ? 'new' : 'delivered';
  await sbRest(`orders?id=eq.${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: nextStatus })
  });
  await loadOrders();
};

window.deleteOrder = async function(id) {
  await sbRest(`orders?id=eq.${id}`, { method: 'DELETE' });
  await loadOrders();
};

window.clearAllOrders = async function() {
  if (!confirm('Удалить все задачи за сегодня и очистить маршрут?')) return;
  await sbRest(`orders?delivery_date=eq.${todayStr}`, { method: 'DELETE' });
  builtRouteSteps = [];
  activeRouteStart = null;
  activeRouteStats = '';
  clearRouteOverlays();
  document.getElementById('route-result-container').style.display = 'none';
  document.getElementById('route-summary-bar').classList.remove('active');
  await syncRouteToCloud();
  await loadOrders();
};

// --- 10. ПАНЕЛЬ АДМИНИСТРАТОРА ---
async function loadUsersList() {
  const users = await sbRest('app_users?select=*&order=created_at.asc');
  appUsers = users || [];
  populateOrderManagerSelect();

  const listEl = document.getElementById('admin-users-list');
  if (!listEl) return;

  listEl.innerHTML = appUsers.map(u => `
    <div class="user-item">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <div>
          <div style="font-weight:600; font-size:14px;">${u.full_name}</div>
          <div style="font-size:11px; color:#6b7280;">ID: ${u.telegram_id} ${u.username ? `(@${u.username})` : ''}</div>
        </div>
        <select style="width:auto; padding:5px 8px; font-size:12px;" onchange="window.changeUserRole(${u.telegram_id}, this.value)">
          <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>👑 Админ</option>
          <option value="driver" ${u.role === 'driver' ? 'selected' : ''}>🚚 Водитель</option>
          <option value="manager" ${u.role === 'manager' ? 'selected' : ''}>💼 Менеджер</option>
        </select>
      </div>
    </div>
  `).join('');
}

window.addUserManually = async function() {
  if (!canManageWarehouses()) return;
  const tgId = parseInt(document.getElementById('admin-new-tgid').value.trim(), 10);
  const name = document.getElementById('admin-new-name').value.trim();
  const role = document.getElementById('admin-new-role').value;

  if (!tgId || !name) {
    alert('Укажи числовой Telegram ID и имя сотрудника.');
    return;
  }

  await sbRest('app_users?on_conflict=telegram_id', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ telegram_id: tgId, full_name: name, role }])
  });

  document.getElementById('admin-new-tgid').value = '';
  document.getElementById('admin-new-name').value = '';
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  await loadUsersList();
};

window.changeUserRole = async function(tgId, newRole) {
  if (!canManageWarehouses()) return;
  await sbRest(`app_users?telegram_id=eq.${tgId}`, {
    method: 'PATCH',
    body: JSON.stringify({ role: newRole })
  });
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  await loadUsersList();
};

function renderAdminLiveMonitor() {
  const el = document.getElementById('admin-live-drivers');
  if (!el) return;
  const activeDrivers = driverLocations.filter(d => d.is_online);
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

// --- 11. УМНЫЙ АВТОКОМПЛИТ УЛИЦ КИЕВА И ОБЛАСТИ (REST PLACES API NEW) ---
window.handleSafeAddressInput = function(rawVal) {
  const sugBox = document.getElementById('geo-suggestions');
  const statusEl = document.getElementById('ord-coords-status');

  document.getElementById('ord-lat').value = '';
  document.getElementById('ord-lng').value = '';

  const text = (rawVal || '').trim();
  if (safeGeoTimer) clearTimeout(safeGeoTimer);

  if (text.length < 3) {
    sugBox.classList.remove('open');
    sugBox.innerHTML = '';
    statusEl.textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
    return;
  }

  const coordMatch = text.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (coordMatch) {
    window.selectGeoCandidate(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]), text);
    return;
  }

  safeGeoTimer = setTimeout(async () => {
    try {
      const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': CONFIG.GOOGLE_MAPS_KEY
        },
        body: JSON.stringify({
          input: text,
          includedRegionCodes: ['ua'],
          languageCode: 'uk',
          locationBias: {
            circle: {
              center: { latitude: 50.4501, longitude: 30.5234 },
              radius: 40000.0
            }
          }
        })
      });

      const data = await response.json();

      if (!response.ok || data.error) {
        sugBox.classList.remove('open');
        const errMsg = data.error ? data.error.message : `HTTP ${response.status}`;
        statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ Places (New): ${errMsg}</span>`;
        return;
      }

      const suggestions = data.suggestions || [];
      if (suggestions.length === 0) {
        sugBox.classList.remove('open');
        return;
      }

      const items = suggestions
        .map(s => s.placePrediction)
        .filter(Boolean)
        .map(p => {
          const fullText = p.text?.text || '';
          const mainText = p.structuredFormat?.mainText?.text || fullText;
          const secondaryText = (p.structuredFormat?.secondaryText?.text || '')
            .replace(', Україна', '')
            .replace(', Украина', '');
          const lower = fullText.toLowerCase();
          const rank = lower.includes('київ,') || lower.includes('киев,') ? 0 : (lower.includes('київська') || lower.includes('киевская') ? 1 : 2);
          return { placeId: p.placeId, fullText, mainText, secondaryText, rank };
        })
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 6);

      sugBox.style.cssText = 'background:#1e293b !important; border:1px solid #334155 !important; border-radius:10px; overflow:hidden; margin-top:6px;';
      sugBox.innerHTML = items.map(item => {
        const safeId = item.placeId.replace(/'/g, "\\'");
        const safeLabel = item.fullText.replace(', Україна', '').replace(', Украина', '').replace(/'/g, "\\'");
        return `
          <div class="geo-sug-item" style="background:#1e293b !important; padding:10px 12px; border-bottom:1px solid #334155; cursor:pointer;" onclick="window.pickKyivPrediction('${safeId}', '${safeLabel}')">
            <div style="font-weight:600; font-size:14px; color:#ffffff !important;">${item.mainText}</div>
            ${item.secondaryText ? `<div style="font-size:12px; color:#cbd5e1 !important; margin-top:2px;">${item.secondaryText}</div>` : ''}
          </div>
        `;
      }).join('');
      sugBox.classList.add('open');
    } catch (err) {
      sugBox.classList.remove('open');
      statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ Сетевая ошибка: ${err.message}</span>`;
    }
  }, 300);
};

window.pickKyivPrediction = async function(placeId, fallbackLabel) {
  const sugBox = document.getElementById('geo-suggestions');
  const statusEl = document.getElementById('ord-coords-status');
  sugBox.classList.remove('open');
  statusEl.textContent = 'Определяю координаты...';

  try {
    const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=uk`, {
      headers: {
        'X-Goog-Api-Key': CONFIG.GOOGLE_MAPS_KEY,
        'X-Goog-FieldMask': 'location,formattedAddress'
      }
    });
    const place = await res.json();
    if (res.ok && place.location) {
      const cleanAddr = (place.formattedAddress || fallbackLabel).replace(', Україна', '').replace(', Украина', '');
      window.selectGeoCandidate(place.location.latitude, place.location.longitude, cleanAddr);
      return;
    }
  } catch (e) {
    console.warn('Place details fallback:', e);
  }

  document.getElementById('ord-address').value = fallbackLabel;
  window.geocodeClientAddress(true);
};

window.selectGeoCandidate = function(lat, lng, fullLabel) {
  document.getElementById('ord-lat').value = lat.toFixed(6);
  document.getElementById('ord-lng').value = lng.toFixed(6);
  document.getElementById('ord-address').value = fullLabel;
  document.getElementById('geo-suggestions').classList.remove('open');
  document.getElementById('ord-coords-status').innerHTML = `<span style="color:#059669;font-weight:600;">✅ Google Maps: ${lat.toFixed(5)}, ${lng.toFixed(5)}</span>`;
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
};

window.geocodeClientAddress = function(autoSelectFirst = false) {
  return new Promise((resolve) => {
    const rawAddr = document.getElementById('ord-address').value.trim();
    const statusEl = document.getElementById('ord-coords-status');
    const sugBox = document.getElementById('geo-suggestions');
    const btn = document.getElementById('geo-btn');

    sugBox.classList.remove('open');
    sugBox.innerHTML = '';

    if (!rawAddr) {
      statusEl.innerHTML = '<span style="color:#dc2626;">Введи улицу и номер дома</span>';
      return resolve(false);
    }

    const coordMatch = rawAddr.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
    if (coordMatch) {
      window.selectGeoCandidate(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]), rawAddr);
      return resolve(true);
    }

    if (!geocoder) return resolve(false);

    btn.disabled = true;
    btn.textContent = '⏳...';
    statusEl.textContent = 'Поиск адреса в Google Картах...';

    const lower = rawAddr.toLowerCase();
    const hasCity = lower.includes('київ') || lower.includes('киев') || lower.includes('ірпінь') || lower.includes('ирпень') ||
                    lower.includes('буча') || lower.includes('бровари') || lower.includes('вишневе') || lower.includes('бориспіль') ||
                    lower.includes('софіївська') || lower.includes('петропавлівська') || lower.includes('гатне') || lower.includes('боярка');
    const query = hasCity ? rawAddr : `Київ, ${rawAddr}`;

    const kyivBounds = new google.maps.LatLngBounds(
      new google.maps.LatLng(50.25, 30.20),
      new google.maps.LatLng(50.65, 30.85)
    );

    geocoder.geocode({
      address: query,
      bounds: kyivBounds,
      componentRestrictions: { country: 'UA' },
      language: 'uk'
    }, function(results, status) {
      btn.disabled = false;
      btn.textContent = '🔍 Найти';

      if (status === 'OK' && results && results.length > 0) {
        const parsed = results.slice(0, 5).map(r => {
          const loc = r.geometry.location;
          const shortAddr = r.formatted_address.replace(', Украина', '').replace(', Україна', '');
          return { lat: loc.lat(), lng: loc.lng(), title: shortAddr };
        });

        parsed.sort((a, b) => {
          const isKyivA = a.title.toLowerCase().includes('київ') ? 0 : 1;
          const isKyivB = b.title.toLowerCase().includes('київ') ? 0 : 1;
          return isKyivA - isKyivB;
        });

        if (parsed.length === 1 || autoSelectFirst) {
          window.selectGeoCandidate(parsed[0].lat, parsed[0].lng, parsed[0].title);
          return resolve(true);
        } else {
          document.getElementById('ord-lat').value = parsed[0].lat.toFixed(6);
          document.getElementById('ord-lng').value = parsed[0].lng.toFixed(6);
          statusEl.innerHTML = `<span style="color:#059669;font-weight:600;">✅ Выбран 1-й вариант (или уточни ниже):</span>`;
          sugBox.style.cssText = 'background:#1e293b !important; border:1px solid #334155 !important; border-radius:10px; overflow:hidden; margin-top:6px;';
          sugBox.innerHTML = parsed.map(item => {
            const safeTitle = item.title.replace(/'/g, "\\'");
            return `<div class="geo-sug-item" style="background:#1e293b !important; padding:10px 12px; border-bottom:1px solid #334155; cursor:pointer; color:#ffffff !important; font-size:13px;" onclick="window.selectGeoCandidate(${item.lat}, ${item.lng}, '${safeTitle}')"><b>${item.title}</b></div>`;
          }).join('');
          sugBox.classList.add('open');
          return resolve(true);
        }
      } else {
        statusEl.innerHTML = '<span style="color:#d97706;">⚠️ Не найдено по тексту. Нажми 📍 рядом и укажи точку на карте.</span>';
        return resolve(false);
      }
    });
  });
};

window.renderOrderWarehouseChips = function() {
  const filter = (document.getElementById('ord-wh-filter')?.value || '').toLowerCase().trim();
  const container = document.getElementById('ord-wh-chips');
  if (!container) return;
  const filtered = warehouses.filter(w => w.name.toLowerCase().includes(filter));

  if (filtered.length === 0) {
    container.innerHTML = '<div style="font-size:12px; color:#888; padding:4px;">Список складов пуст</div>';
    return;
  }

  container.innerHTML = filtered.map(w => {
    const isSel = selectedWhForOrder.has(Number(w.id));
    return `<div class="wh-chip ${isSel ? 'selected' : ''}" onclick="window.toggleOrderWarehouse(${w.id})">${isSel ? '✓ ' : ''}${w.name}</div>`;
  }).join('');
};

window.toggleOrderWarehouse = function(whId) {
  const numId = Number(whId);
  if (selectedWhForOrder.has(numId)) selectedWhForOrder.delete(numId);
  else selectedWhForOrder.add(numId);
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
  window.renderOrderWarehouseChips();
};

function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getStartCoordinates() {
  return new Promise((resolve) => {
    const val = document.getElementById('start-point-select').value;
    if (val.startsWith('wh_')) {
      const id = parseInt(val.replace('wh_', ''), 10);
      const wh = warehouses.find(w => Number(w.id) === id);
      if (wh) return resolve({ lat: wh.lat, lng: wh.lng, label: wh.name });
    }
    if (val === 'gps' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: 'Текущая позиция' }),
        () => resolve(CONFIG.DEFAULT_START),
        { timeout: 4000 }
      );
    } else {
      resolve(CONFIG.DEFAULT_START);
    }
  });
}

function getSelectedEndPoint() {
  const val = document.getElementById('end-point-select')?.value || 'none';
  if (val === 'home' && CONFIG.END_POINTS && CONFIG.END_POINTS.home) return CONFIG.END_POINTS.home;
  if (val === 'office' && CONFIG.END_POINTS && CONFIG.END_POINTS.office) return CONFIG.END_POINTS.office;
  return null;
}

window.buildOptimalRoute = async function() {
  const activeTasks = orders.filter(o => o.status !== 'delivered');
  if (activeTasks.length === 0) {
    alert('Нет активных задач на сегодня.');
    return;
  }
  const btn = document.getElementById('build-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Считаю маршрут...';

  try {
    const startPos = await getStartCoordinates();
    const endPoint = getSelectedEndPoint();

    const requiredWarehouseIds = new Set();
    activeTasks.forEach(o => (o.warehouse_ids || []).forEach(id => requiredWarehouseIds.add(Number(id))));

    const pendingWarehouses = Array.from(requiredWarehouseIds)
      .map(id => warehouses.find(w => Number(w.id) === id))
      .filter(Boolean);

    const visitedWhIds = new Set();

    const pendingOrders = activeTasks
      .map((o, i) => ({ ...o, orderNum: i + 1 }))
      .filter(o => !isPickupOnlyTask(o));

    const pickupTasksByWh = new Map();
    activeTasks.forEach(o => {
      if (isPickupOnlyTask(o)) {
        (o.warehouse_ids || []).forEach(whId => {
          const numWh = Number(whId);
          if (!pickupTasksByWh.has(numWh)) pickupTasksByWh.set(numWh, []);
          pickupTasksByWh.get(numWh).push(o);
        });
      }
    });

    let curLat = startPos.lat;
    let curLng = startPos.lng;
    const steps = [];

    while (pendingWarehouses.length > 0 || pendingOrders.length > 0) {
      const readyOrders = pendingOrders.filter(o =>
        (o.warehouse_ids || []).every(whId => visitedWhIds.has(Number(whId)))
      );

      let bestCandidate = null;
      let bestScore = Infinity;
      const finishBias = endPoint ? 0.28 : 0;

      pendingWarehouses.forEach((wh, idx) => {
        const d = haversineDist(curLat, curLng, wh.lat, wh.lng);
        const distToFinish = endPoint ? haversineDist(wh.lat, wh.lng, endPoint.lat, endPoint.lng) : 0;
        const score = d - distToFinish * finishBias;
        if (score < bestScore) {
          bestScore = score;
          bestCandidate = { type: 'warehouse', item: wh, idx };
        }
      });

      readyOrders.forEach((ord) => {
        const d = haversineDist(curLat, curLng, ord.lat, ord.lng);
        const distToFinish = endPoint ? haversineDist(ord.lat, ord.lng, endPoint.lat, endPoint.lng) : 0;
        const score = d - distToFinish * finishBias;
        if (score < bestScore) {
          bestScore = score;
          bestCandidate = { type: 'client', item: ord };
        }
      });

      if (!bestCandidate) break;

      if (bestCandidate.type === 'warehouse') {
        const wh = bestCandidate.item;
        const whNumId = Number(wh.id);
        visitedWhIds.add(whNumId);
        pendingWarehouses.splice(bestCandidate.idx, 1);

        const deliveryLabels = activeTasks
          .map((o, i) => ({
            num: i + 1,
            address: o.address,
            isPickup: isPickupOnlyTask(o),
            note: o.note,
            hasWh: (o.warehouse_ids || []).map(Number).includes(whNumId)
          }))
          .filter(x => x.hasWh)
          .map(x => x.isPickup
            ? `📦 №${x.num} На завтра (${x.note || 'в машину'})`
            : `№${x.num} (${x.address.split(',')[0]})`
          );

        const linkedPickupTasks = pickupTasksByWh.get(whNumId) || [];
        const singlePickupOrderId = (linkedPickupTasks.length === 1 && deliveryLabels.length === 1)
          ? linkedPickupTasks[0].id
          : null;

        steps.push({
          type: 'warehouse',
          warehouseId: whNumId,
          orderId: singlePickupOrderId,
          title: `Забрать товар: ${wh.name}`,
          subtitle: `Назначение: ${deliveryLabels.join(', ')}`,
          note: wh.note,
          phone: wh.phone,
          managerName: '',
          lat: wh.lat,
          lng: wh.lng,
          done: false
        });
        curLat = wh.lat;
        curLng = wh.lng;
      } else {
        const ord = bestCandidate.item;
        const pIdx = pendingOrders.findIndex(x => x.id === ord.id);
        if (pIdx !== -1) pendingOrders.splice(pIdx, 1);

        steps.push({
          type: 'client',
          orderId: ord.id,
          rawAddress: ord.address,
          title: `Доставка №${ord.orderNum}: ${ord.address}`,
          subtitle: ord.note || 'Отдать заказ клиенту',
          note: '',
          phone: ord.client_phone || '',
          managerName: getManagerDisplayName(ord.manager_id),
          lat: ord.lat,
          lng: ord.lng,
          done: false
        });
        curLat = ord.lat;
        curLng = ord.lng;
      }
    }

    if (endPoint) {
      steps.push({
        type: 'finish',
        title: `Конечная остановка: ${endPoint.label}`,
        subtitle: `Завершение маршрута (${endPoint.lat}, ${endPoint.lng})`,
        note: '',
        phone: '',
        managerName: '',
        lat: endPoint.lat,
        lng: endPoint.lng,
        done: false
      });
    }

    // Синхронизируем номера доставок в подписях складов с реальными номерами точек на карте
    const orderStepNumMap = new Map();
    steps.forEach((st, idx) => {
      if (st.type === 'client' && st.orderId) {
        const routePointNum = idx + 1;
        orderStepNumMap.set(Number(st.orderId), routePointNum);
        const rawAddr = st.rawAddress || st.title.replace(/^Доставка №\d+:\s*/, '');
        st.title = `Доставка (точка №${routePointNum}): ${rawAddr}`;
      }
    });

    steps.forEach((st) => {
      if (st.type === 'warehouse' && st.warehouseId) {
        const linkedLabels = activeTasks
          .filter(o => (o.warehouse_ids || []).map(Number).includes(Number(st.warehouseId)))
          .map(o => {
            if (isPickupOnlyTask(o)) {
              const mgr = getManagerDisplayName(o.manager_id);
              return `📦 На завтра (${o.note || 'в машину'}${mgr ? ` • ${mgr}` : ''})`;
            }
            const realPointNum = orderStepNumMap.get(Number(o.id));
            const shortAddr = (o.address || '').split(',')[0];
            return realPointNum
              ? `точка №${realPointNum} (${shortAddr})`
              : `${shortAddr}`;
          });
        if (linkedLabels.length > 0) {
          st.subtitle = `Назначение: ${linkedLabels.join(', ')}`;
        }
      }
    });

    builtRouteSteps = steps;
    activeRouteStart = startPos;
    activeRouteDate = todayStr;

    await drawRouteOnMapAndList(startPos, steps, true);
    await syncRouteToCloud();
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 Пересчитать маршрут';
  }
};

function clearRouteOverlays() {
  gRouteOverlays.forEach(item => item.setMap(null));
  gRouteOverlays = [];
}

async function drawRouteOnMapAndList(startPos, steps, fitMap = true) {
  clearRouteOverlays();
  const bounds = gmap ? new google.maps.LatLngBounds() : null;

  if (gmap) {
    const startLatLng = { lat: startPos.lat, lng: startPos.lng };
    bounds.extend(startLatLng);
    const startMarker = new google.maps.Marker({
      position: startLatLng,
      map: gmap,
      label: { text: 'S', color: '#ffffff', fontWeight: 'bold', fontSize: '12px' },
      icon: { path: google.maps.SymbolPath.CIRCLE, scale: 13, fillColor: '#111827', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 },
      zIndex: 500
    });
    startMarker.addListener('click', () => {
      sharedInfoWindow.setContent(`<div style="color:#111827 !important; font-size:13px;"><b>Старт:</b> ${startPos.label}</div>`);
      sharedInfoWindow.open(gmap, startMarker);
    });
    gRouteOverlays.push(startMarker);
  }

  const coordsList = [`${startPos.lng},${startPos.lat}`];
  steps.forEach((st, idx) => {
    coordsList.push(`${st.lng},${st.lat}`);
    if (gmap) {
      const pos = { lat: st.lat, lng: st.lng };
      bounds.extend(pos);
      const isFinish = st.type === 'finish';
      const fillColor = isFinish ? '#f59e0b' : (st.type === 'warehouse' ? '#2563eb' : '#10b981');
      const m = new google.maps.Marker({
        position: pos,
        map: gmap,
        label: { text: isFinish ? '🏁' : String(idx + 1), color: '#ffffff', fontWeight: 'bold', fontSize: '12px' },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 14,
          fillColor,
          fillOpacity: st.done ? 0.45 : 1,
          strokeColor: '#ffffff',
          strokeWeight: 2
        },
        zIndex: 600 + idx
      });
      m.addListener('click', () => {
        clearHighlightOverlays();
        const normPhone = normalizeUaPhone(st.phone);
        const safePhone = normPhone.replace(/'/g, "\\'");
        const mgrBlock = st.managerName ? `<div style="margin-top:3px; color:#2563eb !important; font-weight:600; font-size:12px;">💼 Менеджер: ${st.managerName}</div>` : '';
        const extraNote = st.note ? `<div style="margin-top:4px; color:#b45309 !important; font-weight:600;">🔑 ${st.note}</div>` : '';
        const phoneBlock = normPhone
          ? `<div style="margin-top:4px; color:#111827 !important;">📞 <b style="color:#111827 !important;">${normPhone}</b> <button type="button" onclick="window.openTelegramChat('${safePhone}')" style="margin-left:4px; padding:2px 6px; border:none; border-radius:5px; background:#0ea5e9; color:#fff !important; font-size:11px; cursor:pointer;">✈️ Чат</button></div>`
          : '';
        sharedInfoWindow.setContent(`
          <div style="color:#111827 !important; font-size:13px; max-width:240px; line-height:1.35;">
            <div style="font-weight:700; color:#111827 !important;">${idx + 1}. ${st.title}</div>
            ${mgrBlock}
            <div style="color:#374151 !important; margin-top:3px;">${st.subtitle}</div>
            ${extraNote}
            ${phoneBlock}
            <button type="button" onclick="window.openExternalNav(${st.lat}, ${st.lng})" style="margin-top:7px; padding:5px 9px; border:none; border-radius:6px; background:#2563eb; color:#fff !important; font-size:12px; font-weight:600; cursor:pointer;">🧭 В навигатор</button>
          </div>
        `);
        sharedInfoWindow.open(gmap, m);
      });
      gRouteOverlays.push(m);
    }
  });

  let distKm = 0;
  let durMin = 0;
  try {
    const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${coordsList.join(';')}?overview=full&geometries=geojson`;
    const res = await fetch(osrmUrl);
    const data = await res.json();
    if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
      const route = data.routes[0];
      distKm = (route.distance / 1000).toFixed(1);
      durMin = Math.round(route.duration / 60);
      if (gmap && route.geometry && route.geometry.coordinates) {
        const path = route.geometry.coordinates.map(c => ({ lat: c[1], lng: c[0] }));
        const poly = new google.maps.Polyline({ path, geodesic: true, strokeColor: '#2563eb', strokeOpacity: 0.85, strokeWeight: 5, map: gmap });
        gRouteOverlays.push(poly);
        if (fitMap) gmap.fitBounds(bounds, 45);
      }
    } else {
      throw new Error('OSRM fallback');
    }
  } catch (e) {
    const latlngs = [{ lat: startPos.lat, lng: startPos.lng }, ...steps.map(s => ({ lat: s.lat, lng: s.lng }))];
    for (let i = 0; i < latlngs.length - 1; i++) {
      distKm += haversineDist(latlngs[i].lat, latlngs[i].lng, latlngs[i + 1].lat, latlngs[i + 1].lng) * 1.25;
    }
    distKm = distKm.toFixed(1);
    durMin = Math.round(distKm * 1.8);
    if (gmap) {
      const poly = new google.maps.Polyline({ path: latlngs, geodesic: true, strokeColor: '#2563eb', strokeOpacity: 0.75, strokeWeight: 4, map: gmap });
      gRouteOverlays.push(poly);
      if (fitMap) gmap.fitBounds(bounds, 45);
    }
  }

  activeRouteStats = `~${distKm} км • ~${durMin} мин в пути`;
  document.getElementById('route-stats-inline').textContent = activeRouteStats;
  document.getElementById('map-route-stats').textContent = activeRouteStats;
  document.getElementById('route-summary-bar').classList.add('active');
  document.getElementById('route-result-container').style.display = 'block';
  renderRouteStepsList();
}

window.toggleStepDone = async function(idx) {
  const st = builtRouteSteps[idx];
  if (!st) return;
  st.done = !st.done;
  if (st.orderId) {
    await sbRest(`orders?id=eq.${st.orderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: st.done ? 'delivered' : 'new' })
    });
  }
  if (tg.HapticFeedback) tg.HapticFeedback.impactOccurred('light');
  renderRouteStepsList();
  if (activeRouteStart) {
    drawRouteOnMapAndList(activeRouteStart, builtRouteSteps, false);
  }
  await syncRouteToCloud();
};

function renderRouteStepsList() {
  const container = document.getElementById('route-steps-list');
  container.innerHTML = builtRouteSteps.map((st, idx) => {
    const isFinish = st.type === 'finish';
    const isClient = st.type === 'client';
    const badgeClass = isFinish ? 'step-wh' : (st.type === 'warehouse' ? 'step-wh' : 'step-client');
    const badgeStyle = isFinish ? 'background:#f59e0b;' : '';
    const icon = isFinish ? '🏁' : (st.type === 'warehouse' ? '🏭' : '🏠');
    const normPhone = normalizeUaPhone(st.phone);
    const safePhone = normPhone.replace(/'/g, "\\'");

    const managerRow = st.managerName
      ? `<div style="font-size:11px; color:#2563eb; font-weight:600; margin-top:2px;">💼 Менеджер: ${st.managerName}</div>`
      : '';

    const contactRow = normPhone
      ? `
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:5px;">
          <button type="button" class="wh-btn wh-btn-map" style="padding:4px 8px; font-size:11px;" onclick="window.openTelegramChat('${safePhone}')">✈️ Чат (${normPhone})</button>
          ${isClient ? `<button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" onclick="window.openRequisitesModal('${safePhone}')">💳 Реквизиты</button>` : ''}
        </div>
      `
      : (isClient ? `<div style="margin-top:5px;"><button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" onclick="window.openRequisitesModal('')">💳 Скопировать реквизиты ФОП</button></div>` : '');

    return `
      <div class="route-step ${st.done ? 'done' : ''}">
        <div class="step-num ${badgeClass}" style="${badgeStyle}">${isFinish ? '🏁' : idx + 1}</div>
        <div class="step-body">
          <div class="step-title">${icon} ${st.title}</div>
          ${managerRow}
          <div class="step-sub">${st.subtitle}</div>
          ${st.note ? `<div class="wh-note-badge" style="margin-top:4px;">🔑 ${st.note}</div>` : ''}
          ${contactRow}
          <div class="step-actions">
            <button type="button" class="wh-btn wh-btn-nav" onclick="window.openExternalNav(${st.lat}, ${st.lng})">🧭 В навигатор</button>
            <button type="button" class="wh-btn ${st.done ? 'wh-btn-edit' : 'wh-btn-map'}" onclick="window.toggleStepDone(${idx})">${st.done ? '↩️ Вернуть' : '✅ Выполнено'}</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  const gmapsContainer = document.getElementById('gmaps-links-container');
  const chunkSize = 9;
  const chunks = [];
  for (let i = 0; i < builtRouteSteps.length; i += chunkSize) {
    chunks.push(builtRouteSteps.slice(i, i + chunkSize));
  }

  gmapsContainer.innerHTML = chunks.map((chunk, cIdx) => {
    const dest = chunk[chunk.length - 1];
    const waypoints = chunk.slice(0, -1).map(s => `${s.lat},${s.lng}`).join('|');
    let url = `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}&travelmode=driving`;
    if (waypoints) url += `&waypoints=${encodeURIComponent(waypoints)}`;
    const label = chunks.length > 1
      ? `🗺️ Открыть в Google Maps (Часть ${cIdx + 1} из ${chunks.length})`
      : `🗺️ Открыть весь маршрут в Google Maps`;
    return `<button type="button" class="btn btn-primary" onclick="window.openExternalUrl('${url}')">${label}</button>`;
  }).join('');
}

// --- 12. ВСПОМОГАТЕЛЬНЫЕ UI-ФУНКЦИИ ---
function populateStartSelect() {
  const sel = document.getElementById('start-point-select');
  if (!sel) return;
  const currentVal = sel.value;
  sel.innerHTML = `
    <option value="gps">📡 Моя текущая геопозиция (GPS)</option>
    <option value="obolonsky">🏠 ${CONFIG.DEFAULT_START.label}</option>
    ${warehouses.map(w => `<option value="wh_${w.id}">🏭 Старт со склада: ${w.name}</option>`).join('')}
  `;
  if ([...sel.options].some(o => o.value === currentVal)) sel.value = currentVal;
}

window.switchTab = function(tab) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`screen-${tab}`).classList.add('active');
  document.getElementById(`tab-${tab}`).classList.add('active');
  if (tab === 'map') {
    createGoogleMapInstance();
    if (gmap) {
      setTimeout(() => {
        google.maps.event.trigger(gmap, 'resize');
        gmap.setCenter(gmap.getCenter() || { lat: 50.4501, lng: 30.5234 });
      }, 120);
    }
  }
};

window.toggleTraffic = function() {
  if (!gmap || !trafficLayer) return;
  isTrafficOn = !isTrafficOn;
  trafficLayer.setMap(isTrafficOn ? gmap : null);
  document.getElementById('traffic-btn').classList.toggle('active', isTrafficOn);
};

window.toggleMapType = function() {
  if (!gmap) return;
  isHybrid = !isHybrid;
  gmap.setMapTypeId(isHybrid ? 'hybrid' : 'roadmap');
  const btn = document.getElementById('maptype-btn');
  btn.classList.toggle('active', isHybrid);
  btn.textContent = isHybrid ? '🗺️ Схема' : '🛰️ Спутник';
};

window.startPickMode = function(target) {
  if (target === 'warehouse' && !canManageWarehouses()) return;
  pickTarget = target;
  document.getElementById('pick-banner-text').textContent = target === 'warehouse'
    ? '📍 Кликни на ворота склада на карте'
    : '📍 Кликни на дом клиента на карте';
  document.getElementById('pick-banner').classList.add('active');
  document.getElementById('map-controls').style.display = 'none';
  window.switchTab('map');
};

window.cancelPickMode = function() {
  const prev = pickTarget;
  pickTarget = null;
  document.getElementById('pick-banner').classList.remove('active');
  document.getElementById('map-controls').style.display = 'flex';
  if (prev === 'warehouse') {
    window.switchTab('warehouses');
    window.toggleAddForm(true);
  } else {
    window.switchTab('orders');
  }
};

window.toggleAddForm = function(forceOpen = null) {
  if (!canManageWarehouses()) return;
  const body = document.getElementById('add-form-body');
  const arrow = document.getElementById('form-arrow');
  const shouldOpen = forceOpen !== null ? forceOpen : !body.classList.contains('open');
  body.classList.toggle('open', shouldOpen);
  arrow.textContent = shouldOpen ? '▲' : '▼';
};

window.resetWhForm = function() {
  document.getElementById('wh-edit-id').value = '';
  document.getElementById('wh-name').value = '';
  document.getElementById('wh-phone').value = '';
  document.getElementById('wh-coords').value = '';
  document.getElementById('wh-note').value = '';
  document.getElementById('form-title').textContent = '➕ Добавить новый склад';
  document.getElementById('save-wh-btn').textContent = 'Сохранить в облако';
  document.getElementById('cancel-edit-btn').style.display = 'none';
  window.toggleAddForm(false);
};

window.focusPoint = function(lat, lng) {
  window.switchTab('map');
  if (gmap) {
    gmap.setCenter({ lat, lng });
    gmap.setZoom(14);
  }
};

window.openExternalUrl = function(url) {
  if (tg && typeof tg.openLink === 'function') tg.openLink(url);
  else window.open(url, '_blank');
};

window.openExternalNav = function(lat, lng) {
  window.openExternalUrl(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`);
};

window.copyText = function(text, btnEl) {
  if (!text) return;
  const done = () => {
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = '✅ Скопировано';
      setTimeout(() => { btnEl.textContent = orig; }, 1500);
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done);
  }
};

// Запуск
initAuthAndData();
