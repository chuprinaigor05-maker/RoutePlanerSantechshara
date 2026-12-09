import { state, haptic, getEffectiveRadiusKm, isDriverOnline } from './state.js';
import { esc, toNumber, formatTime, haversineDist, normalizeUaPhone, isValidLatLng } from './utils.js';
import { renderRouteUI, findEnRouteWarehouses, isOwnRoute, syncRouteToCloud } from './route.js';
import { setTaskMode, renderOrderWarehouseChips } from './ui-orders.js';

let switchTabCallback = null;
let toggleAddFormCallback = null;

export function registerMapCallbacks({ onSwitchTab, onToggleAddForm }) {
  switchTabCallback = onSwitchTab;
  toggleAddFormCallback = onToggleAddForm;
}

export function clearHighlightOverlays() {
  state.gHighlightOverlays.forEach(o => o.setMap(null));
  state.gHighlightOverlays = [];
}

export function clearRouteOverlays() {
  state.gRouteOverlays.forEach(item => item.setMap(null));
  state.gRouteOverlays = [];
}

function closePopup() {
  state.sharedInfoWindow?.close();
  state.openDriverId = null;
  clearHighlightOverlays();
}

export function resetPickState() {
  state.pickTarget = null;
  document.getElementById('pick-banner')?.classList.remove('active');
  const controls = document.getElementById('map-controls');
  if (controls) controls.style.display = 'flex';
}

export function createGoogleMapInstance() {
  if (state.gmap) return;
  if (!window.google || !window.google.maps) return;
  const mapEl = document.getElementById('map');
  if (!mapEl) return;

  state.gmap = new google.maps.Map(mapEl, {
    center: { lat: 50.4501, lng: 30.5234 },
    zoom: 11,
    disableDefaultUI: true,
    zoomControl: false,
    clickableIcons: false,
    gestureHandling: 'greedy'
  });

  state.geocoder = new google.maps.Geocoder();
  state.trafficLayer = new google.maps.TrafficLayer();
  state.sharedInfoWindow = new google.maps.InfoWindow();

  state.sharedInfoWindow.addListener('closeclick', () => {
    state.openDriverId = null;
    clearHighlightOverlays();
  });

  state.gmap.addListener('click', (e) => {
    if (!state.pickTarget) {
      closePopup();
      return;
    }
    const lat = e.latLng.lat().toFixed(6);
    const lng = e.latLng.lng().toFixed(6);

    if (state.pickTarget === 'warehouse') {
      document.getElementById('wh-coords').value = `${lat}, ${lng}`;
    } else if (state.pickTarget === 'order') {
      document.getElementById('ord-lat').value = lat;
      document.getElementById('ord-lng').value = lng;
      document.getElementById('geo-suggestions').classList.remove('open');
      document.getElementById('ord-coords-status').textContent = `✅ Точка выбрана: ${lat}, ${lng}`;
      if (!document.getElementById('ord-address').value.trim()) {
        document.getElementById('ord-address').value = `Точка на карте (${lat}, ${lng})`;
      }
    }

    haptic('success');
    cancelPickMode();
  });

  renderWarehousesOnMap();
  renderDriversOnMap();
  if (state.activeRouteStart && state.builtRouteSteps.length > 0) {
    drawRouteOnMapAndList(state.activeRouteStart, state.builtRouteSteps, false);
  }
}

export function renderWarehousesOnMap() {
  if (!state.gmap) return;
  state.gWhMarkers.forEach(m => m.setMap(null));
  state.gWhMarkers = [];

  state.warehouses.filter(w => isValidLatLng(w.lat, w.lng)).forEach(w => {
    const marker = new google.maps.Marker({
      position: { lat: w.lat, lng: w.lng },
      map: state.gmap,
      title: w.name,
      label: w.is_np ? { text: 'НП', color: '#ffffff', fontWeight: 'bold', fontSize: '9px' } : undefined,
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: w.is_np ? 11 : 7,
        fillColor: w.is_np ? '#dc2626' : '#2563eb',
        fillOpacity: 0.9,
        strokeColor: '#ffffff',
        strokeWeight: 2
      }
    });

    const phone = normalizeUaPhone(w.phone);
    const popupHtml = `
      <div style="color:#111827 !important; font-size:13px; max-width:235px; line-height:1.35;">
        <div style="font-weight:700; color:#111827 !important;">${w.is_np ? '📮 Новая почта: ' : '🏭 '}${esc(w.name)}</div>
        ${w.note ? `<div style="color:#b45309 !important; font-weight:600; margin-top:3px;">🔑 ${esc(w.note)}</div>` : ''}
        ${w.phone ? `<div style="margin-top:4px; color:#111827 !important;">📞 <span style="user-select:all;font-weight:600;color:#111827 !important;">${esc(w.phone)}</span> ${phone ? `<button type="button" data-act="openChat" data-phone="${esc(phone)}" style="margin-left:4px;padding:2px 6px;border:none;border-radius:5px;background:#0ea5e9;color:#fff !important;font-size:11px;cursor:pointer;">✈️</button> <button type="button" data-act="copy" data-text="${esc(phone)}" style="margin-left:4px;padding:2px 6px;border:none;border-radius:5px;background:#059669;color:#fff !important;font-size:11px;cursor:pointer;">📋 Скопировать</button>` : ''}</div>` : ''}
        <button type="button" data-act="openNav" data-lat="${esc(w.lat)}" data-lng="${esc(w.lng)}" style="margin-top:7px;padding:5px 9px;border:none;border-radius:6px;background:#2563eb;color:#fff !important;font-size:12px;font-weight:600;cursor:pointer;">🧭 Поехать</button>
      </div>`;

    marker.addListener('click', () => {
      clearHighlightOverlays();
      state.openDriverId = null;
      state.sharedInfoWindow.setContent(popupHtml);
      state.sharedInfoWindow.open(state.gmap, marker);
    });
    state.gWhMarkers.push(marker);
  });
}

function drawDriverRadiusAndHighlights(driver, radiusKm, matchedWarehouses, nextTarget) {
  clearHighlightOverlays();
  if (!state.gmap) return;

  const center = { lat: driver.lat, lng: driver.lng };

  state.gHighlightOverlays.push(new google.maps.Circle({
    strokeColor: '#2563eb', strokeOpacity: 0.45, strokeWeight: 1.5,
    fillColor: '#2563eb', fillOpacity: 0.08,
    map: state.gmap, center, radius: radiusKm * 1000, clickable: false
  }));

  if (nextTarget) {
    state.gHighlightOverlays.push(new google.maps.Polyline({
      path: [center, { lat: nextTarget.lat, lng: nextTarget.lng }],
      geodesic: true, strokeColor: '#10b981', strokeOpacity: 0.65, strokeWeight: 3,
      map: state.gmap, clickable: false
    }));
  }

  matchedWarehouses.forEach(w => {
    state.gHighlightOverlays.push(new google.maps.Marker({
      position: { lat: w.lat, lng: w.lng },
      map: state.gmap,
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
    }));
  });
}

function driverPopupHtml(driver, list, nextTarget, radius) {
  const targetBlock = nextTarget
    ? `<div style="font-size:11px; color:#059669 !important; background:#10b98115; padding:4px 7px; border-radius:6px; margin-top:5px;">🎯 Следующая точка: <b style="color:#059669 !important;">${esc(nextTarget.title)}</b></div>`
    : '<div style="font-size:11px; color:#6b7280 !important; margin-top:4px;">Активных точек маршрута пока нет — показаны все базы рядом</div>';

  const listHtml = list.length > 0
    ? list.map(w => {
        const detourText = nextTarget
          ? (w.detourKm < 0.7 ? 'прямо по пути' : `крюк +${w.detourKm.toFixed(1)} км`)
          : `${w.distFromDriver.toFixed(1)} км от машины`;
        return `
          <div style="padding:6px 0; border-bottom:1px solid #e5e7eb; display:flex; justify-content:space-between; align-items:center; gap:6px;">
            <div style="flex:1; min-width:0;">
              <div style="font-weight:600; font-size:12px; color:#111827 !important; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${w.is_np ? '📮' : '🏭'} ${esc(w.name)}</div>
              <div style="font-size:11px; color:#4b5563 !important;">${w.distFromDriver.toFixed(1)} км • <span style="color:#d97706 !important; font-weight:600;">${esc(detourText)}</span></div>
            </div>
            <button type="button" data-act="orderFromWh" data-id="${Number(w.id)}" style="padding:4px 7px; border:none; border-radius:6px; background:#2563eb; color:#fff !important; font-size:11px; font-weight:600; cursor:pointer; white-space:nowrap;">+ Заказ</button>
          </div>`;
      }).join('')
    : `<div style="font-size:12px; color:#6b7280 !important; padding:8px 0;">В радиусе ${esc(radius)} км по пути складов нет.</div>`;

  return `
    <div style="color:#111827 !important; font-size:13px; width:265px; max-width:78vw;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <b style="color:#111827 !important;">🚚 ${esc(driver.driver_name)}</b>
        <span style="font-size:11px; color:#059669 !important; font-weight:600;">${esc(driver.speed || 0)} км/ч</span>
      </div>
      <div style="font-size:11px; color:#6b7280 !important;">Обновлено в ${esc(formatTime(driver.updated_at))}</div>
      ${targetBlock}
      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; padding-top:6px; border-top:1px solid #e5e7eb;">
        <span style="font-size:11px; font-weight:700; color:#374151 !important;">Склады по пути (${list.length}):</span>
        <span style="font-size:11px; font-weight:700; color:#2563eb !important;">радиус ${esc(radius)} км</span>
      </div>
      <div style="max-height:175px; overflow-y:auto; margin-top:4px;">${listHtml}</div>
    </div>`;
}

/** Показывает попап водителя и подсветку его радиуса. marker нужен только при открытии по клику. */
export function showDriverPopup(driver, marker = null) {
  if (!state.gmap || !state.sharedInfoWindow) return;
  const radius = getEffectiveRadiusKm();
  const { list, nextTarget } = findEnRouteWarehouses(driver, radius);
  state.openDriverId = Number(driver.driver_id);
  drawDriverRadiusAndHighlights(driver, radius, list, nextTarget);
  state.sharedInfoWindow.setContent(driverPopupHtml(driver, list, nextTarget, radius));
  if (marker) state.sharedInfoWindow.open(state.gmap, marker);
}

/** Обновляет открытый попап водителя (например, после смены радиуса). */
export function refreshOpenDriverPopup() {
  if (state.openDriverId === null) return;
  const driver = state.driverLocations.find(d => Number(d.driver_id) === Number(state.openDriverId));
  if (driver) showDriverPopup(driver, null);
}

export function renderDriversOnMap() {
  if (!state.gmap) return;
  state.gDriverMarkers.forEach(m => m.setMap(null));
  state.gDriverMarkers = [];

  state.driverLocations.filter(d => isDriverOnline(d) && isValidLatLng(d.lat, d.lng)).forEach(d => {
    const marker = new google.maps.Marker({
      position: { lat: d.lat, lng: d.lng },
      map: state.gmap,
      title: `🚚 ${d.driver_name} — нажми, чтобы увидеть склады по пути`,
      label: { text: '🚚', fontSize: '22px' },
      zIndex: 999
    });
    marker.addListener('click', () => showDriverPopup(d, marker));
    state.gDriverMarkers.push(marker);
  });
}

async function fetchOsrmRoute(points) {
  const coords = points.map(p => `${p.lng},${p.lat}`).join(';');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`,
      { signal: controller.signal }
    );
    const data = await res.json();
    if (data.code !== 'Ok' || !data.routes?.length) return null;
    const route = data.routes[0];
    return {
      path: route.geometry.coordinates.map(c => ({ lat: c[1], lng: c[0] })),
      distKm: route.distance / 1000,
      durMin: Math.round(route.duration / 60),
      // Время каждого отрезка: нужно серверу для напоминания «набрать клиента за час»
      legsMin: (route.legs || []).map(l => Math.round((Number(l.duration) || 0) / 60))
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function straightLineRoute(points) {
  let distKm = 0;
  const legsMin = [];
  for (let i = 0; i < points.length - 1; i++) {
    const km = haversineDist(points[i].lat, points[i].lng, points[i + 1].lat, points[i + 1].lng) * 1.25;
    distKm += km;
    legsMin.push(Math.round(km * 1.8));
  }
  return { path: points, distKm, durMin: Math.round(distKm * 1.8), legsMin, approximate: true };
}

/** Записывает в точки маршрута время отрезка до каждой из них. true — что-то поменялось. */
function applyLegMinutes(valid, legsMin) {
  if (!Array.isArray(legsMin) || legsMin.length !== valid.length) return false;
  let changed = false;
  valid.forEach((st, i) => {
    const m = Math.max(0, Number(legsMin[i]) || 0);
    if (st.legMin !== m) {
      st.legMin = m;
      changed = true;
    }
  });
  return changed;
}

export async function drawRouteOnMapAndList(startPos, steps, fitMap = true) {
  clearRouteOverlays();
  const valid = steps.filter(s => isValidLatLng(s.lat, s.lng));
  const bounds = state.gmap ? new google.maps.LatLngBounds() : null;

  if (state.gmap) {
    const startLatLng = { lat: startPos.lat, lng: startPos.lng };
    bounds.extend(startLatLng);
    const startMarker = new google.maps.Marker({
      position: startLatLng,
      map: state.gmap,
      label: { text: 'S', color: '#ffffff', fontWeight: 'bold', fontSize: '12px' },
      icon: { path: google.maps.SymbolPath.CIRCLE, scale: 13, fillColor: '#111827', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 },
      zIndex: 500
    });
    startMarker.addListener('click', () => {
      state.sharedInfoWindow.setContent(`<div style="color:#111827 !important; font-size:13px;"><b>Старт:</b> ${esc(startPos.label || '')}</div>`);
      state.sharedInfoWindow.open(state.gmap, startMarker);
    });
    state.gRouteOverlays.push(startMarker);
  }

  valid.forEach((st, idx) => {
    if (!state.gmap) return;
    const pos = { lat: st.lat, lng: st.lng };
    bounds.extend(pos);
    const isFinish = st.type === 'finish';
    const fillColor = isFinish
      ? '#f59e0b'
      : (st.type === 'np_drop' ? '#dc2626' : (st.type === 'warehouse' ? (st.isNp ? '#dc2626' : '#2563eb') : '#10b981'));
    const m = new google.maps.Marker({
      position: pos,
      map: state.gmap,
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
      state.openDriverId = null;
      const phone = normalizeUaPhone(st.phone);
      const nameBlock = st.clientName ? `<div style="margin-top:3px; color:#111827 !important; font-weight:600; font-size:12px;">👤 ${esc(st.clientName)}</div>` : '';
      const mgrBlock = st.managerName ? `<div style="margin-top:3px; color:#2563eb !important; font-weight:600; font-size:12px;">💼 Менеджер: ${esc(st.managerName)}</div>` : '';
      const extraNote = st.note ? `<div style="margin-top:4px; color:#b45309 !important; font-weight:600;">🔑 ${esc(st.note)}</div>` : '';
      const phoneBlock = phone
        ? `<div style="margin-top:6px; display:flex; gap:6px; flex-wrap:wrap;"><button type="button" data-act="openChat" data-phone="${esc(phone)}" style="padding:4px 8px; border:none; border-radius:5px; background:#0ea5e9; color:#fff !important; font-size:12px; cursor:pointer;">✈️ Чат</button><button type="button" data-act="copy" data-text="${esc(phone)}" style="padding:4px 8px; border:none; border-radius:5px; background:#059669; color:#fff !important; font-size:12px; cursor:pointer;">📞 Скопировать номер</button></div>`
        : '';
      state.sharedInfoWindow.setContent(`
        <div style="color:#111827 !important; font-size:13px; max-width:240px; line-height:1.35;">
          <div style="font-weight:700; color:#111827 !important;">${idx + 1}. ${esc(st.title)}</div>
          ${nameBlock}
          ${mgrBlock}
          <div style="color:#374151 !important; margin-top:3px;">${esc(st.subtitle)}</div>
          ${extraNote}
          ${phoneBlock}
          <button type="button" data-act="openNav" data-lat="${esc(st.lat)}" data-lng="${esc(st.lng)}" style="margin-top:7px; padding:5px 9px; border:none; border-radius:6px; background:#2563eb; color:#fff !important; font-size:12px; font-weight:600; cursor:pointer;">🧭 В навигатор</button>
        </div>`);
      state.sharedInfoWindow.open(state.gmap, m);
    });
    state.gRouteOverlays.push(m);
  });

  const points = [{ lat: startPos.lat, lng: startPos.lng }, ...valid.map(s => ({ lat: s.lat, lng: s.lng }))];

  // Ответ OSRM кэшируем по координатам: опрос каждые 20 с не должен дёргать сервис заново.
  const cacheKey = points.map(p => `${p.lng},${p.lat}`).join(';');
  let route = state.routeCache?.key === cacheKey ? state.routeCache.value : null;
  if (!route) {
    route = await fetchOsrmRoute(points);
    if (route) state.routeCache = { key: cacheKey, value: route };
    else route = straightLineRoute(points);
  }

  if (state.gmap) {
    const poly = new google.maps.Polyline({
      path: route.path,
      geodesic: true,
      strokeColor: '#2563eb',
      strokeOpacity: route.approximate ? 0.75 : 0.85,
      strokeWeight: route.approximate ? 4 : 5,
      map: state.gmap
    });
    state.gRouteOverlays.push(poly);
    if (fitMap) state.gmap.fitBounds(bounds, 45);
  }

  // Отрезки сохраняем в свой маршрут — по ним сервер считает, когда водитель будет у клиента.
  if (applyLegMinutes(valid, route.legsMin) && isOwnRoute()) {
    syncRouteToCloud().catch(e => console.warn('Не удалось сохранить отрезки маршрута:', e));
  }

  const distKm = route.distKm.toFixed(1);
  state.activeRouteStats = `~${distKm} км • ~${route.durMin} мин в пути`;
  const statsEl = document.getElementById('map-route-stats');
  if (statsEl) statsEl.textContent = state.activeRouteStats;
  renderRouteUI();
}

export function createOrderFromEnRouteWarehouse(warehouseId) {
  setTaskMode('delivery');
  state.selectedWhForOrder.clear();
  state.selectedWhForOrder.add(Number(warehouseId));
  closePopup();
  renderOrderWarehouseChips();
  switchTabCallback?.('orders');
  document.getElementById('orders-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
  window.openOrderForm?.();
  document.getElementById('ord-address')?.focus();
  haptic('success');
}

export function toggleTraffic() {
  if (!state.gmap || !state.trafficLayer) return;
  state.isTrafficOn = !state.isTrafficOn;
  state.trafficLayer.setMap(state.isTrafficOn ? state.gmap : null);
  document.getElementById('traffic-btn')?.classList.toggle('active', state.isTrafficOn);
}

export function toggleMapType() {
  if (!state.gmap) return;
  state.isHybrid = !state.isHybrid;
  state.gmap.setMapTypeId(state.isHybrid ? 'hybrid' : 'roadmap');
  const btn = document.getElementById('maptype-btn');
  btn.classList.toggle('active', state.isHybrid);
  btn.textContent = state.isHybrid ? '🗺️ Схема' : '🛰️ Спутник';
}

export function startPickMode(target) {
  state.pickTarget = target;
  document.getElementById('pick-banner-text').textContent = target === 'warehouse'
    ? '📍 Кликни на ворота склада на карте'
    : '📍 Кликни на дом клиента на карте';
  document.getElementById('pick-banner').classList.add('active');
  document.getElementById('map-controls').style.display = 'none';
  switchTabCallback?.('map');
}

export function cancelPickMode() {
  const prev = state.pickTarget;
  resetPickState();
  if (prev === 'warehouse') {
    switchTabCallback?.('warehouses');
    toggleAddFormCallback?.(true);
  } else {
    switchTabCallback?.('orders');
  }
}

export function focusPoint(lat, lng) {
  const la = toNumber(lat);
  const ln = toNumber(lng);
  if (!isValidLatLng(la, ln)) return;
  switchTabCallback?.('map');
  if (state.gmap) {
    state.gmap.setCenter({ lat: la, lng: ln });
    state.gmap.setZoom(14);
  }
}
