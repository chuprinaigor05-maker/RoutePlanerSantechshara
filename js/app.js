import {
  state, tg, sbRest, canManageWarehouses, normalizeUaPhone, setupRealtimeSubscriptions
} from './state.js';
import {
  handleSafeAddressInput, pickKyivPrediction, selectGeoCandidate, geocodeClientAddress
} from './geo.js';
import {
  registerRouteCallbacks, buildOptimalRoute, toggleStepDone
} from './route.js';
import {
  registerGpsCallbacks, updateDriverRadiusUI, saveAndApplyDriverRadius,
  pingDriverLocation, loadDriverLocations
} from './gps.js';
import {
  registerOrderCallbacks, setTaskMode, renderOrderWarehouseChips, toggleOrderWarehouse,
  loadOrders, addOrder, toggleOrderDelivered, deleteOrder, clearAllOrders,
  openRequisitesModal, closeRequisitesModal, selectAndCopyRequisite
} from './ui-orders.js';
import {
  registerMapCallbacks, createGoogleMapInstance, renderDriversOnMap,
  buildDriverPopupHtml, drawRouteOnMapAndList, clearRouteOverlays,
  createOrderFromEnRouteWarehouse, toggleTraffic, toggleMapType,
  startPickMode, cancelPickMode, focusPoint
} from './ui-map.js';
import {
  loadWarehouses, renderWarehousesList, saveWarehouse,
  editWarehouse, deleteWarehouse, toggleAddForm, resetWhForm
} from './ui-warehouses.js';
import {
  loadUsersList, addUserManually, changeUserRole,
  loadRequisites, addRequisite, deleteRequisite
} from './ui-admin.js';

export function canManageRoute() {
  return state.currentUser && (state.currentUser.role === 'driver' || state.currentUser.role === 'admin');
}

async function refreshAllSyncState() {
  await Promise.all([
    loadUsersList(),
    loadWarehouses(),
    loadOrders(),
    loadRequisites(),
    loadDriverLocations()
  ]);
}

function switchTab(tab) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`screen-${tab}`).classList.add('active');
  document.getElementById(`tab-${tab}`).classList.add('active');
  if (tab === 'map') {
    createGoogleMapInstance();
    if (state.gmap) {
      setTimeout(() => {
        google.maps.event.trigger(state.gmap, 'resize');
        state.gmap.setCenter(state.gmap.getCenter() || { lat: 50.4501, lng: 30.5234 });
      }, 120);
    }
  }
  refreshAllSyncState().catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.currentUser) {
    refreshAllSyncState().catch(() => {});
  }
});

setInterval(() => {
  if (document.visibilityState === 'visible' && state.currentUser) {
    loadDriverLocations().catch(() => {});
    loadOrders().catch(() => {});
  }
}, 20000);

registerRouteCallbacks({
  onRedrawMap: drawRouteOnMapAndList,
  onClearOverlays: clearRouteOverlays
});

registerGpsCallbacks({
  onRenderDriversOnMap: renderDriversOnMap,
  onBuildDriverPopup: buildDriverPopupHtml
});

registerOrderCallbacks({
  onClearMapOverlays: clearRouteOverlays
});

registerMapCallbacks({
  onSwitchTab: switchTab,
  onToggleAddForm: toggleAddForm
});

window.switchTab = switchTab;
window.initGoogleMap = () => createGoogleMapInstance();
window.onDriverActionLocation = (reason, fallback) => pingDriverLocation(reason, fallback);
window.canManageRoute = canManageRoute;

window.openExternalUrl = function(url) {
  if (tg && typeof tg.openLink === 'function') tg.openLink(url);
  else window.open(url, '_blank');
};

window.openExternalNav = function(lat, lng) {
  pingDriverLocation('навигатор', { lat, lng });
  window.openExternalUrl(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`);
};

window.openTelegramChat = function(rawPhone) {
  const normalized = normalizeUaPhone(rawPhone);
  if (!normalized) {
    alert('Номер телефона не указан');
    return;
  }
  const tgUrl = `https://t.me/${normalized}`;
  if (tg && typeof tg.openTelegramLink === 'function') tg.openTelegramLink(tgUrl);
  else window.openExternalUrl(tgUrl);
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

// Geo
window.handleSafeAddressInput = handleSafeAddressInput;
window.pickKyivPrediction = pickKyivPrediction;
window.selectGeoCandidate = selectGeoCandidate;
window.geocodeClientAddress = geocodeClientAddress;

// Route & Point Ping
window.buildOptimalRoute = buildOptimalRoute;
window.toggleStepDone = toggleStepDone;
window.pingDriverLocation = () => pingDriverLocation('вручную');
window.setDriverRadiusPreset = (km) => saveAndApplyDriverRadius(km);
window.applyCustomDriverRadius = () => {
  const input = document.getElementById('driver-radius-custom');
  if (input) saveAndApplyDriverRadius(input.value);
};
window.setDriverSearchRadius = (driverId, km) => saveAndApplyDriverRadius(km);

// Orders & Requisites modal
window.setTaskMode = setTaskMode;
window.renderOrderWarehouseChips = renderOrderWarehouseChips;
window.toggleOrderWarehouse = toggleOrderWarehouse;
window.addOrder = addOrder;
window.toggleOrderDelivered = toggleOrderDelivered;
window.deleteOrder = deleteOrder;
window.clearAllOrders = clearAllOrders;
window.openRequisitesModal = openRequisitesModal;
window.closeRequisitesModal = closeRequisitesModal;
window.selectAndCopyRequisite = selectAndCopyRequisite;

// Map
window.createOrderFromEnRouteWarehouse = createOrderFromEnRouteWarehouse;
window.toggleTraffic = toggleTraffic;
window.toggleMapType = toggleMapType;
window.startPickMode = (target) => {
  if (target === 'warehouse' && !canManageWarehouses()) return;
  startPickMode(target);
};
window.cancelPickMode = cancelPickMode;
window.focusPoint = focusPoint;

// Warehouses
window.renderWarehousesList = renderWarehousesList;
window.saveWarehouse = saveWarehouse;
window.editWarehouse = editWarehouse;
window.deleteWarehouse = deleteWarehouse;
window.toggleAddForm = toggleAddForm;
window.resetWhForm = resetWhForm;

// Admin
window.addUserManually = addUserManually;
window.changeUserRole = changeUserRole;
window.addRequisite = addRequisite;
window.deleteRequisite = deleteRequisite;

function applyRoleUI() {
  if (!state.currentUser) return;
  const roleNames = { admin: '👑 Админ', driver: '🚚 Водитель', manager: '💼 Менеджер' };
  document.getElementById('db-status-badge').textContent = roleNames[state.currentUser.role] || state.currentUser.role;

  const isDriverOrAdmin = canManageRoute();

  const adminTab = document.getElementById('tab-admin');
  if (adminTab) {
    adminTab.style.display = state.currentUser.role === 'admin' ? 'flex' : 'none';
  }

  const gpsBar = document.getElementById('gps-broadcast-bar');
  if (gpsBar) gpsBar.style.display = isDriverOrAdmin ? 'flex' : 'none';

  const radiusCard = document.getElementById('driver-radius-card');
  if (radiusCard) radiusCard.style.display = isDriverOrAdmin ? 'block' : 'none';
  updateDriverRadiusUI();

  // Скрываем водительский планировщик маршрута и массовую очистку для менеджера
  const buildRouteBlock = document.getElementById('build-route-block');
  if (buildRouteBlock && !isDriverOrAdmin) {
    buildRouteBlock.style.display = 'none';
  }

  const routeResultContainer = document.getElementById('route-result-container');
  if (routeResultContainer && !isDriverOrAdmin) {
    routeResultContainer.style.display = 'none';
  }

  const routeSummaryBar = document.getElementById('route-summary-bar');
  if (routeSummaryBar && !isDriverOrAdmin) {
    routeSummaryBar.style.display = 'none';
  }

  const clearOrdersBtn = document.getElementById('clear-orders-btn');
  if (clearOrdersBtn && !isDriverOrAdmin) {
    clearOrdersBtn.style.display = 'none';
  }

  const whFormToggle = document.getElementById('form-title');
  if (whFormToggle) {
    const whFormCard = whFormToggle.closest('.card');
    if (whFormCard) whFormCard.style.display = canManageWarehouses() ? 'block' : 'none';
  }
}

async function initAuthAndData() {
  const tgUser = tg.initDataUnsafe?.user || { id: 999999999, first_name: 'Админ (Тест)', username: 'local_admin' };
  const statusBadge = document.getElementById('db-status-badge');

  try {
    const allUsers = await sbRest('app_users?select=*&order=created_at.asc');
    state.appUsers = allUsers || [];
    let userRecord = state.appUsers.find(u => Number(u.telegram_id) === Number(tgUser.id));

    if (!userRecord) {
      const isFirstUser = state.appUsers.length === 0;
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
      state.appUsers.push(userRecord);
    }

    state.currentUser = userRecord;
    applyRoleUI();

    await refreshAllSyncState();

    if (canManageRoute()) {
      pingDriverLocation('открытие');
    }

    setupRealtimeSubscriptions({
      onOrders: loadOrders,
      onWarehouses: loadWarehouses,
      onRequisites: loadRequisites,
      onDriverLocations: loadDriverLocations,
      onUsers: async () => {
        await loadUsersList();
        await loadOrders();
      },
      onFallbackPoll: refreshAllSyncState
    });
  } catch (err) {
    console.error('Ошибка инициализации Supabase:', err);
    if (statusBadge) statusBadge.textContent = 'Ошибка БД';
    const listEl = document.getElementById('orders-list');
    if (listEl) {
      listEl.innerHTML = `<div style="padding:12px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca; border-radius:8px; font-size:12px;"><b>Ошибка БД:</b> ${err.message}</div>`;
    }
  }
}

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

initAuthAndData();
