import { state, tg, haversineDist, normalizeUaPhone } from './state.js';
import { renderRouteStepsList, findEnRouteWarehouses } from './route.js';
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
    clearHighlightOverlays();
  });

  state.gmap.addListener('click', function(e) {
    if (!state.pickTarget) {
      state.sharedInfoWindow.close();
      clearHighlightOverlays();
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
      document.getElementById('ord-coords-status').innerHTML = `<span style="color:#059669;font-weight:600;">✅ Точка выбрана: ${lat}, ${lng}</span>`;
      if (!document.getElementById('ord-address').value.trim()) {
        document.getElementById('ord-address').value = `Точка на карте (${lat}, ${lng})`;
      }
    }

    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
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

  state.warehouses.forEach(w => {
    const marker = new google.maps.Marker({
      position: { lat: w.lat, lng: w.lng },
      map: state.gmap,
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

  const circle = new google.maps.Circle({
    strokeColor: '#2563eb',
    strokeOpacity: 0.45,
    strokeWeight: 1.5,
    fillColor: '#2563eb',
    fillOpacity: 0.08,
    map: state.gmap,
    center,
    radius: radiusKm * 1000,
    clickable: false
  });
  state.gHighlightOverlays.push(circle);

  if (nextTarget) {
    const targetLine = new google.maps.Polyline({
      path: [center, { lat: nextTarget.lat, lng: nextTarget.lng }],
      geodesic: true,
      strokeColor: '#10b981',
      strokeOpacity: 0.65,
      strokeWeight: 3,
      map: state.gmap,
      clickable: false
    });
    state.gHighlightOverlays.push(targetLine);
  }

  matchedWarehouses.forEach(w => {
    const ring = new google.maps.Marker({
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
    });
    state.gHighlightOverlays.push(ring);
  });
}

export function buildDriverPopupHtml(driver) {
  const updatedTime = new Date(driver.updated_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const { list, nextTarget } = findEnRouteWarehouses(driver.lat, driver.lng, state.nearbyRadiusKm);

  drawDriverRadiusAndHighlights(driver, state.nearbyRadiusKm, list, nextTarget);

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
    : `<div style="font-size:12px; color:#6b7280 !important; padding:8px 0;">В радиусе ${state.nearbyRadiusKm} км по пути складов нет. Увеличь радиус в настройках водителя.</div>`;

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
          <button type="button" onclick="window.setDriverSearchRadius(${driver.driver_id}, 5)" style="padding:2px 7px; border-radius:5px; border:1px solid #2563eb; font-size:11px; font-weight:600; cursor:pointer; background:${state.nearbyRadiusKm === 5 ? '#2563eb' : '#fff'}; color:${state.nearbyRadiusKm === 5 ? '#fff' : '#2563eb'} !important;">5 км</button>
          <button type="button" onclick="window.setDriverSearchRadius(${driver.driver_id}, 10)" style="padding:2px 7px; border-radius:5px; border:1px solid #2563eb; font-size:11px; font-weight:600; cursor:pointer; background:${state.nearbyRadiusKm === 10 ? '#2563eb' : '#fff'}; color:${state.nearbyRadiusKm === 10 ? '#fff' : '#2563eb'} !important;">10 км</button>
        </div>
      </div>

      <div style="max-height:175px; overflow-y:auto; margin-top:4px;">
        ${listHtml}
      </div>
    </div>
  `;
}

export function renderDriversOnMap() {
  if (!state.gmap) return;
  state.gDriverMarkers.forEach(m => m.setMap(null));
  state.gDriverMarkers = [];

  state.driverLocations.forEach(d => {
    if (!d.is_online) return;
    const marker = new google.maps.Marker({
      position: { lat: d.lat, lng: d.lng },
      map: state.gmap,
      title: `🚚 ${d.driver_name} — нажми, чтобы увидеть склады по пути`,
      label: { text: '🚚', fontSize: '22px' },
      zIndex: 999
    });
    marker.addListener('click', () => {
      state.sharedInfoWindow.setContent(buildDriverPopupHtml(d));
      state.sharedInfoWindow.open(state.gmap, marker);
    });
    state.gDriverMarkers.push(marker);
  });
}

export async function drawRouteOnMapAndList(startPos, steps, fitMap = true) {
  clearRouteOverlays();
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
      state.sharedInfoWindow.setContent(`<div style="color:#111827 !important; font-size:13px;"><b>Старт:</b> ${startPos.label}</div>`);
      state.sharedInfoWindow.open(state.gmap, startMarker);
    });
    state.gRouteOverlays.push(startMarker);
  }

  const coordsList = [`${startPos.lng},${startPos.lat}`];
  steps.forEach((st, idx) => {
    coordsList.push(`${st.lng},${st.lat}`);
    if (state.gmap) {
      const pos = { lat: st.lat, lng: st.lng };
      bounds.extend(pos);
      const isFinish = st.type === 'finish';
      const fillColor = isFinish ? '#f59e0b' : (st.type === 'warehouse' ? '#2563eb' : '#10b981');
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
        const normPhone = normalizeUaPhone(st.phone);
        const safePhone = normPhone.replace(/'/g, "\\'");
        const mgrBlock = st.managerName ? `<div style="margin-top:3px; color:#2563eb !important; font-weight:600; font-size:12px;">💼 Менеджер: ${st.managerName}</div>` : '';
        const extraNote = st.note ? `<div style="margin-top:4px; color:#b45309 !important; font-weight:600;">🔑 ${st.note}</div>` : '';
        const phoneBlock = normPhone
          ? `<div style="margin-top:4px; color:#111827 !important;">📞 <b style="color:#111827 !important;">${normPhone}</b> <button type="button" onclick="window.openTelegramChat('${safePhone}')" style="margin-left:4px; padding:2px 6px; border:none; border-radius:5px; background:#0ea5e9; color:#fff !important; font-size:11px; cursor:pointer;">✈️ Чат</button></div>`
          : '';
        state.sharedInfoWindow.setContent(`
          <div style="color:#111827 !important; font-size:13px; max-width:240px; line-height:1.35;">
            <div style="font-weight:700; color:#111827 !important;">${idx + 1}. ${st.title}</div>
            ${mgrBlock}
            <div style="color:#374151 !important; margin-top:3px;">${st.subtitle}</div>
            ${extraNote}
            ${phoneBlock}
            <button type="button" onclick="window.openExternalNav(${st.lat}, ${st.lng})" style="margin-top:7px; padding:5px 9px; border:none; border-radius:6px; background:#2563eb; color:#fff !important; font-size:12px; font-weight:600; cursor:pointer;">🧭 В навигатор</button>
          </div>
        `);
        state.sharedInfoWindow.open(state.gmap, m);
      });
      state.gRouteOverlays.push(m);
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
      if (state.gmap && route.geometry && route.geometry.coordinates) {
        const path = route.geometry.coordinates.map(c => ({ lat: c[1], lng: c[0] }));
        const poly = new google.maps.Polyline({ path, geodesic: true, strokeColor: '#2563eb', strokeOpacity: 0.85, strokeWeight: 5, map: state.gmap });
        state.gRouteOverlays.push(poly);
        if (fitMap) state.gmap.fitBounds(bounds, 45);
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
    if (state.gmap) {
      const poly = new google.maps.Polyline({ path: latlngs, geodesic: true, strokeColor: '#2563eb', strokeOpacity: 0.75, strokeWeight: 4, map: state.gmap });
      state.gRouteOverlays.push(poly);
      if (fitMap) state.gmap.fitBounds(bounds, 45);
    }
  }

  state.activeRouteStats = `~${distKm} км • ~${durMin} мин в пути`;
  document.getElementById('route-stats-inline').textContent = state.activeRouteStats;
  document.getElementById('map-route-stats').textContent = state.activeRouteStats;
  document.getElementById('route-summary-bar').classList.add('active');
  document.getElementById('route-result-container').style.display = 'block';
  renderRouteStepsList();
}

export function createOrderFromEnRouteWarehouse(warehouseId) {
  setTaskMode('delivery');
  state.selectedWhForOrder.clear();
  state.selectedWhForOrder.add(Number(warehouseId));
  state.sharedInfoWindow.close();
  clearHighlightOverlays();
  renderOrderWarehouseChips();
  switchTabCallback?.('orders');
  const scrollArea = document.getElementById('orders-scroll');
  if (scrollArea) scrollArea.scrollTo({ top: 0, behavior: 'smooth' });
  const addrInput = document.getElementById('ord-address');
  if (addrInput) addrInput.focus();
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
}

export function toggleTraffic() {
  if (!state.gmap || !state.trafficLayer) return;
  state.isTrafficOn = !state.isTrafficOn;
  state.trafficLayer.setMap(state.isTrafficOn ? state.gmap : null);
  document.getElementById('traffic-btn').classList.toggle('active', state.isTrafficOn);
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
  state.pickTarget = null;
  document.getElementById('pick-banner').classList.remove('active');
  document.getElementById('map-controls').style.display = 'flex';
  if (prev === 'warehouse') {
    switchTabCallback?.('warehouses');
    toggleAddFormCallback?.(true);
  } else {
    switchTabCallback?.('orders');
  }
}

export function focusPoint(lat, lng) {
  switchTabCallback?.('map');
  if (state.gmap) {
    state.gmap.setCenter({ lat, lng });
    state.gmap.setZoom(14);
  }
}
