import { CONFIG } from './config.js';
import {
  state, tg, todayStr, sbRest, haversineDist,
  isPickupOnlyTask, getManagerDisplayName, normalizeUaPhone
} from './state.js';

let mapRedrawCallback = null;
let clearMapOverlaysCallback = null;

export function registerRouteCallbacks({ onRedrawMap, onClearOverlays }) {
  mapRedrawCallback = onRedrawMap;
  clearMapOverlaysCallback = onClearOverlays;
}

export async function syncRouteToCloud() {
  if (!state.currentUser) return;
  const routePayload = state.builtRouteSteps.length > 0
    ? {
        date: todayStr,
        start: state.activeRouteStart,
        steps: state.builtRouteSteps,
        stats: state.activeRouteStats,
        updatedAt: new Date().toISOString()
      }
    : null;

  try {
    const existing = state.driverLocations.find(d => Number(d.driver_id) === Number(state.currentUser.telegram_id));
    if (existing) {
      await sbRest(`driver_locations?driver_id=eq.${state.currentUser.telegram_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ route_data: routePayload })
      });
    } else if (state.activeRouteStart) {
      await sbRest('driver_locations?on_conflict=driver_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{
          driver_id: state.currentUser.telegram_id,
          driver_name: state.currentUser.full_name,
          lat: state.lastKnownCoords ? state.lastKnownCoords.latitude : state.activeRouteStart.lat,
          lng: state.lastKnownCoords ? state.lastKnownCoords.longitude : state.activeRouteStart.lng,
          speed: 0,
          is_online: state.isGpsTracking,
          route_data: routePayload,
          updated_at: new Date().toISOString()
        }])
      });
    }
  } catch (err) {
    console.warn('Не удалось синхронизировать маршрут:', err);
  }
}

export function hydrateSharedRouteFromDrivers() {
  const canSeeRouteControls = window.canManageRoute ? window.canManageRoute() : true;
  const driverWithRoute = state.driverLocations.find(
    d => d.route_data && d.route_data.date === todayStr && Array.isArray(d.route_data.steps) && d.route_data.steps.length > 0
  );

  if (driverWithRoute) {
    const rd = driverWithRoute.route_data;
    state.builtRouteSteps = rd.steps;
    state.activeRouteStart = rd.start || CONFIG.DEFAULT_START;
    state.activeRouteStats = rd.stats || '';
    state.activeRouteDate = rd.date;

    if (canSeeRouteControls) {
      if (state.activeRouteStats) {
        document.getElementById('route-stats-inline').textContent = state.activeRouteStats;
        document.getElementById('map-route-stats').textContent = state.activeRouteStats;
      }
      document.getElementById('route-summary-bar').classList.add('active');
      document.getElementById('route-result-container').style.display = 'block';
      renderRouteStepsList();
    } else {
      document.getElementById('route-summary-bar').classList.remove('active');
      document.getElementById('route-result-container').style.display = 'none';
    }
    mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, false);
  } else if (state.activeRouteDate === todayStr) {
    state.builtRouteSteps = [];
    state.activeRouteStart = null;
    state.activeRouteStats = '';
    clearMapOverlaysCallback?.();
    document.getElementById('route-result-container').style.display = 'none';
    document.getElementById('route-summary-bar').classList.remove('active');
  }
}

function getStartCoordinates() {
  return new Promise((resolve) => {
    const val = document.getElementById('start-point-select').value;
    if (val.startsWith('wh_')) {
      const id = parseInt(val.replace('wh_', ''), 10);
      const wh = state.warehouses.find(w => Number(w.id) === id);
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
  if (val === 'home' && CONFIG.END_POINTS?.home) return CONFIG.END_POINTS.home;
  if (val === 'office' && CONFIG.END_POINTS?.office) return CONFIG.END_POINTS.office;
  return null;
}

export async function buildOptimalRoute() {
  const activeTasks = state.orders.filter(o => o.status !== 'delivered');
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
      .map(id => state.warehouses.find(w => Number(w.id) === id))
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

        const linkedPickupTasks = pickupTasksByWh.get(whNumId) || [];
        const totalLinked = activeTasks.filter(o => (o.warehouse_ids || []).map(Number).includes(whNumId)).length;
        const singlePickupOrderId = (linkedPickupTasks.length === 1 && totalLinked === 1)
          ? linkedPickupTasks[0].id
          : null;

        steps.push({
          type: 'warehouse',
          warehouseId: whNumId,
          orderId: singlePickupOrderId,
          title: `Забрать товар: ${wh.name}`,
          subtitle: '',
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
            return realPointNum ? `точка №${realPointNum} (${shortAddr})` : shortAddr;
          });
        st.subtitle = linkedLabels.length > 0 ? `Назначение: ${linkedLabels.join(', ')}` : 'Забор товара';
      }
    });

    state.builtRouteSteps = steps;
    state.activeRouteStart = startPos;
    state.activeRouteDate = todayStr;

    if (mapRedrawCallback) await mapRedrawCallback(startPos, steps, true);
    await syncRouteToCloud();
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 Пересчитать маршрут';
  }
}

export async function toggleStepDone(idx) {
  const st = state.builtRouteSteps[idx];
  if (!st) return;
  const wasDone = st.done;
  st.done = !st.done;
  if (st.orderId) {
    await sbRest(`orders?id=eq.${st.orderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: st.done ? 'delivered' : 'new' })
    });
  }
  if (tg.HapticFeedback) tg.HapticFeedback.impactOccurred('light');
  renderRouteStepsList();
  if (state.activeRouteStart && mapRedrawCallback) {
    await mapRedrawCallback(state.activeRouteStart, state.builtRouteSteps, false);
  }
  await syncRouteToCloud();

  if (!wasDone && st.done) {
    window.onDriverActionLocation?.('шаг выполнен', { lat: st.lat, lng: st.lng });
  }
}

export function renderRouteStepsList() {
  const container = document.getElementById('route-steps-list');
  if (!container) return;

  container.innerHTML = state.builtRouteSteps.map((st, idx) => {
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
  for (let i = 0; i < state.builtRouteSteps.length; i += chunkSize) {
    chunks.push(state.builtRouteSteps.slice(i, i + chunkSize));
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

export function getNextTargetForDriver(driverLat, driverLng) {
  const nextStep = state.builtRouteSteps.find(st => !st.done && st.type !== 'finish');
  if (nextStep) {
    return { lat: nextStep.lat, lng: nextStep.lng, title: nextStep.title };
  }

  const activeDeliveries = state.orders.filter(o => o.status !== 'delivered' && !isPickupOnlyTask(o));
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

export function findEnRouteWarehouses(driverLat, driverLng, radiusKm = 10) {
  const nextTarget = getNextTargetForDriver(driverLat, driverLng);
  const directDistToTarget = nextTarget
    ? haversineDist(driverLat, driverLng, nextTarget.lat, nextTarget.lng)
    : 0;

  const candidates = state.warehouses.map(w => {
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
