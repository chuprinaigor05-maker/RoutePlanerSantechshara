import {
  state, tg, sbRest, canManageWarehouses, canManageRoute, canBroadcastLocation, setupRealtimeSubscriptions,
  openExternalUrl, openTelegramChat, copyToClipboard, haptic, showToast
} from './state.js';
import { toNumber, isValidLatLng } from './utils.js';
import { CONFIG } from './config.js';
import {
  handleSafeAddressInput, pickKyivPrediction, selectGeoCandidate, geocodeClientAddress
} from './geo.js';
import {
  registerRouteCallbacks, buildOptimalRoute, toggleStepDone, renderRouteUI, markArrived
} from './route.js';
import {
  registerGpsCallbacks, updateDriverRadiusUI, saveAndApplyDriverRadius,
  pingDriverLocation, loadDriverLocations
} from './gps.js';
import {
  setTaskMode, renderOrderWarehouseChips, toggleOrderWarehouse,
  loadOrders, addOrder, toggleOrderDelivered, deleteOrder, clearAllOrders, renderOrdersList,
  openRequisitesModal, closeRequisitesModal, selectAndCopyRequisite
} from './ui-orders.js';
import {
  registerMapCallbacks, createGoogleMapInstance, renderDriversOnMap,
  drawRouteOnMapAndList, clearRouteOverlays, createOrderFromEnRouteWarehouse,
  toggleTraffic, toggleMapType, startPickMode, cancelPickMode, focusPoint,
  resetPickState, refreshOpenDriverPopup, onMapShown, centerMapOnMe
} from './ui-map.js';
import {
  registerProblemCallbacks, openProblemModal, pickProblemReason, returnPostponed
} from './problems.js';
import {
  loadWarehouses, renderWarehousesList, saveWarehouse,
  editWarehouse, deleteWarehouse, toggleAddForm, resetWhForm
} from './ui-warehouses.js';
import {
  loadUsersList, addUserManually, changeUserRole,
  loadRequisites, addRequisite, deleteRequisite
} from './ui-admin.js';
import {
  loadHistory, openClientCard, openWarehouseCard, applyHistoryAddress,
  deleteHistoryOrder, deleteHistoryClient, deleteHistoryVisit, clearWarehouseHistory
} from './ui-history.js';
import { signInWithTelegram } from './auth.js';
import { refreshCargo, refreshAdminCargo, initCargoMemory } from './ui-cargo.js';
import { refreshCargo as legacyCargo, setCargoView } from './ui-cargo-legacy.js';

async function refreshAllSyncState() {
  await Promise.all([
    loadUsersList(),
    loadWarehouses(),
    loadOrders(),
    loadRequisites(),
    loadDriverLocations()
  ]);
}

const TAB_TITLES = { orders: 'Маршрут', map: 'Карта', cargo: 'В машине', warehouses: 'Склады', history: 'История', admin: 'Админ' };

function switchTab(tab) {
  if (tab === 'cargo' && !canManageRoute()) return;
  if (state.pickTarget && tab !== 'map') resetPickState();
  const titleEl = document.getElementById('topbar-title');
  if (titleEl) titleEl.textContent = TAB_TITLES[tab] || '';
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`screen-${tab}`)?.classList.add('active');
  document.getElementById(`tab-${tab}`)?.classList.add('active');
  if (tab === 'map') {
    createGoogleMapInstance();
    if (state.gmap) setTimeout(onMapShown, 120);
  }
  if (tab === 'history') loadHistory(); // архив грузим только по требованию
  if (tab === 'cargo') refreshCargo();
  if (tab === 'admin') refreshAdminCargo();
  refreshAllSyncState().catch(err => console.warn('Синхронизация не удалась:', err));
}

function openNavigator(lat, lng) {
  pingDriverLocation('навигатор', { lat, lng });
  openExternalUrl(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`);
}

async function copyWithFeedback(text) {
  if (!text) return;
  const ok = await copyToClipboard(text);
  if (ok) haptic('success');
  showToast(ok ? `Скопировано: ${text}` : 'Не удалось скопировать');
}

// ---------- Делегирование событий ----------
// Все кнопки, которые строятся из данных, используют data-act вместо inline onclick.
// Так данные из БД никогда не попадают в JavaScript-код страницы.
const ACTIONS = {
  cargoView: (ds) => setCargoView(ds.view),
  cargoRefresh: () => refreshCargo(),
  openChat: (ds) => openTelegramChat(ds.phone),
  openReq: (ds) => openRequisitesModal(ds.phone),
  openNav: (ds) => {
    const lat = toNumber(ds.lat);
    const lng = toNumber(ds.lng);
    if (isValidLatLng(lat, lng)) openNavigator(lat, lng);
  },
  openUrl: (ds) => { if (ds.url) openExternalUrl(ds.url); },
  focus: (ds) => focusPoint(ds.lat, ds.lng),
  copy: (ds, el) => copyWithFeedback(ds.text, el),
  toggleStep: (ds, el, event) => toggleStepDone(Number(ds.idx), event),
  markArrived: (ds) => markArrived(Number(ds.idx)),
  toggleOrder: (ds, el, event) => toggleOrderDelivered(Number(ds.id), ds.next === '1', event),
  deleteOrder: (ds) => deleteOrder(Number(ds.id)),
  editWh: (ds) => editWarehouse(Number(ds.id)),
  deleteWh: (ds) => deleteWarehouse(Number(ds.id)),
  delReq: (ds) => deleteRequisite(Number(ds.id)),
  pickReq: (ds) => selectAndCopyRequisite(Number(ds.idx)),
  toggleWh: (ds) => toggleOrderWarehouse(Number(ds.id)),
  pickGeo: (ds) => selectGeoCandidate(toNumber(ds.lat), toNumber(ds.lng), ds.label || ''),
  pickPlace: (ds) => pickKyivPrediction(ds.placeId, ds.label || ''),
  orderFromWh: (ds) => createOrderFromEnRouteWarehouse(Number(ds.id)),
  openClient: (ds) => openClientCard(ds.phone),
  openWhHistory: (ds) => openWarehouseCard(ds.id, ds.name),
  histUseAddr: (ds) => applyHistoryAddress(ds.idx),
  openProblem: (ds) => openProblemModal(ds.ids),
  pickProblem: (ds) => pickProblemReason(ds.reason),
  returnToday: (ds) => returnPostponed(ds.id),
  histDelOrder: (ds) => deleteHistoryOrder(ds.id, ds.phone),
  histDelClient: (ds) => deleteHistoryClient(ds.phone),
  histDelVisit: (ds) => deleteHistoryVisit(ds.id, ds.whId, ds.whName),
  histClearWh: (ds) => clearWarehouseHistory(ds.whId, ds.whName)
};

const CHANGE_ACTIONS = {
  role: (ds, el) => changeUserRole(Number(ds.id), el.value)
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  Promise.resolve(fn(el.dataset, el, e)).catch(err => alert('Ошибка: ' + err.message));
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (!el) return;
  const fn = CHANGE_ACTIONS[el.dataset.change];
  if (fn) Promise.resolve(fn(el.dataset, el)).catch(err => alert('Ошибка: ' + err.message));
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.currentUser) {
    refreshAllSyncState().catch(() => {});
    refreshCargo();
    // Вернулись в приложение (например, из навигатора) — сразу берём позицию, чтобы поймать приезд.
    pingDriverLocation('возврат').catch(() => {});
  }
});

setInterval(() => {
  if (document.visibilityState === 'visible' && state.currentUser) {
    loadDriverLocations().catch(() => {});
    loadOrders().catch(() => {});
    refreshCargo();
  }
}, 20000);

initCargoMemory();
document.getElementById('legacy').ontoggle = e => { if(e.target.open) legacyCargo(); };

registerRouteCallbacks({
  onRedrawMap: drawRouteOnMapAndList,
  onClearOverlays: clearRouteOverlays,
  onOrdersChanged: renderOrdersList
});

registerProblemCallbacks({ onOrdersChanged: renderOrdersList });

registerGpsCallbacks({
  onRenderDriversOnMap: renderDriversOnMap,
  onRefreshDriverPopup: refreshOpenDriverPopup
});

registerMapCallbacks({
  onSwitchTab: switchTab,
  onToggleAddForm: toggleAddForm
});

// Функции, которые вызываются из HTML-разметки index.html
window.switchTab = switchTab;
window.centerMapOnMe = () => centerMapOnMe();
window.initGoogleMap = () => createGoogleMapInstance();

// Карта Google грузится отсюда, а не из index.html: ключ хранится только в config.js.
(function loadGoogleMaps() {
  const s = document.createElement('script');
  s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(CONFIG.GOOGLE_MAPS_KEY) +
    '&language=ru&region=UA&callback=initGoogleMap';
  s.async = true;
  s.defer = true;
  document.head.appendChild(s);
})();
window.onDriverActionLocation = (reason, fallback) => pingDriverLocation(reason, fallback);
window.handleSafeAddressInput = handleSafeAddressInput;
window.pickKyivPrediction = pickKyivPrediction;
window.selectGeoCandidate = selectGeoCandidate;
window.geocodeClientAddress = geocodeClientAddress;
window.buildOptimalRoute = buildOptimalRoute;
window.toggleStepDone = toggleStepDone;
window.pingDriverLocation = () => pingDriverLocation('вручную');
window.setDriverRadiusPreset = (km) => saveAndApplyDriverRadius(km);
window.applyCustomDriverRadius = () => {
  const input = document.getElementById('driver-radius-custom');
  if (input) saveAndApplyDriverRadius(input.value);
};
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
window.createOrderFromEnRouteWarehouse = createOrderFromEnRouteWarehouse;
window.toggleTraffic = toggleTraffic;
window.toggleMapType = toggleMapType;
window.startPickMode = (target) => {
  if (target === 'warehouse' && !canManageWarehouses()) return;
  startPickMode(target);
};
window.cancelPickMode = cancelPickMode;
window.focusPoint = focusPoint;
window.renderWarehousesList = renderWarehousesList;
window.saveWarehouse = saveWarehouse;
window.editWarehouse = editWarehouse;
window.deleteWarehouse = deleteWarehouse;
window.toggleAddForm = toggleAddForm;
window.resetWhForm = resetWhForm;
window.addUserManually = addUserManually;
window.changeUserRole = changeUserRole;
window.addRequisite = addRequisite;
window.deleteRequisite = deleteRequisite;
window.openExternalUrl = openExternalUrl;
window.openTelegramChat = openTelegramChat;

function applyRoleUI() {
  if (!state.currentUser) return;
  const roleNames = { admin: '👑 Админ', driver: '🚚 Водитель', manager: '💼 Менеджер' };
  const badge = document.getElementById('db-status-badge');
  if (badge) badge.textContent = roleNames[state.currentUser.role] || state.currentUser.role;

  const adminTab = document.getElementById('tab-admin');
  if (adminTab) adminTab.style.display = canManageWarehouses() ? 'flex' : 'none';

  const broadcast = canBroadcastLocation();
  document.getElementById('tab-cargo').style.display = canManageRoute() ? 'flex' : 'none';
  const gpsBar = document.getElementById('gps-broadcast-bar');
  if (gpsBar) gpsBar.style.display = broadcast ? 'flex' : 'none';

  const radiusCard = document.getElementById('driver-radius-card');
  if (radiusCard) radiusCard.style.display = broadcast ? 'block' : 'none';
  updateDriverRadiusUI();

  const whFormCard = document.getElementById('form-title')?.closest('.card');
  if (whFormCard) whFormCard.style.display = canManageWarehouses() ? 'block' : 'none';

  renderRouteUI();
}

function showFatal(message) {
  const badge = document.getElementById('db-status-badge');
  if (badge) badge.textContent = 'Нет доступа';
  const listEl = document.getElementById('orders-list');
  if (!listEl) return;
  listEl.textContent = '';
  const box = document.createElement('div');
  box.style.cssText = 'padding:12px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca; border-radius:8px; font-size:12px;';
  box.textContent = message;
  listEl.appendChild(box);
}

async function initAuthAndData() {
  // Без пользователя Telegram доступ закрыт. Раньше здесь подставлялся «тестовый админ»
  // с фиксированным id — любой, кто открыл страницу в браузере, получал аккаунт в базе.
  const tgUser = tg.initDataUnsafe?.user;
  if (!tgUser || !tgUser.id) {
    showFatal('Открой приложение через Telegram-бота. Вне Telegram доступ закрыт.');
    return;
  }

  // Вход по подписи Telegram. Пока в базе не включены строгие правила, при сбое входа
  // приложение продолжит работать по-старому; после включения без входа база данных не отдаст.
  let signInError = null;
  try {
    await signInWithTelegram(tg.initData);
  } catch (e) {
    signInError = e;
    console.warn('Вход через Telegram не удался:', e);
    if (e.status === 403) {
      showFatal('Доступ отключён администратором.');
      return;
    }
  }

  try {
    const allUsers = await sbRest('app_users?select=*&order=created_at.asc');
    state.appUsers = allUsers || [];
    let me = state.appUsers.find(u => Number(u.telegram_id) === Number(tgUser.id));

    if (!me) {
      // Первый пользователь в пустой базе становится админом. Остальные — менеджерами.
      const role = state.appUsers.length === 0 ? 'admin' : 'manager';
      const fullName = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || `User ${tgUser.id}`;
      const inserted = await sbRest('app_users', {
        method: 'POST',
        headers: { 'Prefer': 'return=representation' },
        body: JSON.stringify([{
          telegram_id: tgUser.id,
          full_name: fullName,
          username: tgUser.username || '',
          role
        }])
      });
      me = (inserted && inserted[0]) || { telegram_id: tgUser.id, full_name: fullName, role, is_active: true };
      state.appUsers.push(me);
    }

    if (me.is_active === false) {
      showFatal('Доступ отключён администратором.');
      return;
    }

    state.currentUser = me;
    applyRoleUI();
    await refreshAllSyncState();

    if (canBroadcastLocation()) pingDriverLocation('открытие');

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
    const badge = document.getElementById('db-status-badge');
    if (badge) badge.textContent = 'Ошибка БД';
    showFatal(signInError
      ? `Не удалось войти (${signInError.message}). Закрой приложение и открой заново через бота.`
      : 'Ошибка БД: ' + err.message);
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
