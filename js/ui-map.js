import { state, haptic, getEffectiveRadiusKm, isDriverOnline, showToast } from './state.js';
import { esc, toNumber, formatTime, haversineDist, normalizeUaPhone, isValidLatLng } from './utils.js';
import { renderRouteUI, findEnRouteWarehouses, isOwnRoute, syncRouteToCloud, forecastForStep } from './route.js';
import { etaText, clockLabel } from './eta.js';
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

// ── Вид карты при открытии и кнопка «Моё местоположение» ─────────────────────
// Карта создаётся при запуске, когда её экран ещё скрыт. Подгонка масштаба на скрытой карте
// даёт почти минимальный зум («вся Украина»), поэтому подгоняем при первом показе.

let mapShownOnce = false;
let pendingRouteFit = false;
let lastRouteBounds = null;
let meMarker = null;
let meAccuracy = null;

function mapIsVisible() {
  const el = document.getElementById('map');
  return Boolean(el && el.offsetWidth > 0 && el.offsetHeight > 0);
}

/** Своя позиция: GPS телефона, а если не ответил — последняя отправленная точка (не старше 30 минут). */
function getMyPosition() {
  const fallback = () => {
    const me = state.driverLocations.find(d => Number(d.driver_id) === Number(state.currentUser?.telegram_id));
    const fresh = me && Date.now() - new Date(me.updated_at).getTime() < 30 * 60000;
    return fresh && isValidLatLng(Number(me.lat), Number(me.lng))
      ? { lat: Number(me.lat), lng: Number(me.lng), acc: null }
      : null;
  };
  if (!navigator.geolocation) return Promise.resolve(fallback());
  return new Promise(resolve => {
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }),
      () => resolve(fallback()),
      { enableHighAccuracy: true, maximumAge: 20000, timeout: 8000 }
    );
  });
}

function showMeOnMap(p) {
  const pos = { lat: p.lat, lng: p.lng };
  if (!meMarker) {
    meMarker = new google.maps.Marker({
      map: state.gmap,
      clickable: false,
      zIndex: 1000,
      icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: '#2563eb', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 3 }
    });
    meAccuracy = new google.maps.Circle({
      map: state.gmap, clickable: false,
      strokeColor: '#2563eb', strokeOpacity: 0.3, strokeWeight: 1, fillColor: '#2563eb', fillOpacity: 0.1
    });
  }
  meMarker.setPosition(pos);
  const acc = Number(p.acc);
  meAccuracy.setCenter(pos);
  meAccuracy.setRadius(Number.isFinite(acc) && acc < 1500 ? acc : 0);
}

/** Кнопка ◎: центрирует карту на мне. silent — без сообщений (автоматически при первом открытии). */
export async function centerMapOnMe({ silent = false } = {}) {
  if (!state.gmap) return false;
  const btn = document.getElementById('map-locate-btn');
  btn?.classList.add('busy');
  const p = await getMyPosition();
  btn?.classList.remove('busy');
  if (!p) {
    if (!silent) showToast('Не удалось определить местоположение — проверь доступ к геолокации');
    return false;
  }
  showMeOnMap(p);
  state.gmap.panTo({ lat: p.lat, lng: p.lng });
  if ((state.gmap.getZoom() || 0) < 15) state.gmap.setZoom(15);
  if (!silent) haptic('select');
  return true;
}

/** Вызывается, когда экран карты стал видимым. */
export function onMapShown() {
  if (!state.gmap || !mapIsVisible()) return;
  const center = state.gmap.getCenter();
  google.maps.event.trigger(state.gmap, 'resize');
  if (center) state.gmap.setCenter(center);

  if (pendingRouteFit || (!mapShownOnce && lastRouteBounds && state.builtRouteSteps.length)) {
    pendingRouteFit = false;
    mapShownOnce = true;
    if (lastRouteBounds) state.gmap.fitBounds(lastRouteBounds, 45);
    return;
  }
  if (!mapShownOnce) {
    mapShownOnce = true;
    centerMapOnMe({ silent: true }); // маршрута нет — показываем, где я
  }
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
  // Карту открыли раньше, чем догрузились Google Карты
  if (mapIsVisible()) setTimeout(onMapShown, 120);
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
      legsMin: (route.legs || []).map(l => Math.round((Number(l.duration) || 0) / 60)),
      // Длина каждого отрезка: по ней режем общую линию на участки между точками
      legsKm: (route.legs || []).map(l => (Number(l.distance) || 0) / 1000)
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
  return { path: points, distKm, durMin: Math.round(distKm * 1.8), legsMin, approximate: true, straight: true };
}

/**
 * Режет линию маршрута на участки «точка → точка».
 * Для прямых линий участок — просто пара соседних точек. Для дорожной линии OSRM
 * границы ищем по длине: доля пройденного пути до границы равна доле длины отрезков.
 */
function splitPathByLegs(route, legCount) {
  const path = route.path || [];
  if (route.straight) {
    return Array.from({ length: legCount }, (_, i) => path.slice(i, i + 2));
  }
  const legsKm = route.legsKm;
  if (!Array.isArray(legsKm) || legsKm.length !== legCount || path.length < 2) return null;

  const cum = [0];
  for (let i = 1; i < path.length; i++) {
    cum.push(cum[i - 1] + haversineDist(path[i - 1].lat, path[i - 1].lng, path[i].lat, path[i].lng));
  }
  const totalPath = cum[cum.length - 1];
  const totalLegs = legsKm.reduce((a, b) => a + b, 0);
  if (!(totalPath > 0) || !(totalLegs > 0)) return null;

  const parts = [];
  let startIdx = 0;
  let acc = 0;
  for (let k = 0; k < legCount; k++) {
    acc += legsKm[k];
    let endIdx;
    if (k === legCount - 1) {
      endIdx = path.length - 1;
    } else {
      const target = (acc / totalLegs) * totalPath;
      endIdx = startIdx;
      while (endIdx < path.length - 1 && cum[endIdx] < target) endIdx++;
      // ближайшая из двух соседних вершин
      if (endIdx > startIdx && Math.abs(cum[endIdx - 1] - target) < Math.abs(cum[endIdx] - target)) endIdx--;
    }
    parts.push(path.slice(startIdx, endIdx + 1));
    startIdx = endIdx;
  }
  return parts;
}

const LINE_STYLE = {
  passed: { strokeColor: '#9ca3af', strokeOpacity: 0.55, strokeWeight: 4, zIndex: 10 },
  current: { strokeColor: '#10b981', strokeOpacity: 0.95, strokeWeight: 7, zIndex: 30 },
  future: { strokeColor: '#2563eb', strokeOpacity: 0.85, strokeWeight: 5, zIndex: 20 }
};

/** Стрелки направления, чтобы на пересечениях было видно, куда линия идёт дальше. */
function arrowIcons(color) {
  return [{
    icon: {
      path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
      scale: 2.6,
      fillColor: '#ffffff',
      fillOpacity: 1,
      strokeColor: color,
      strokeWeight: 1.5
    },
    offset: '60px',
    repeat: '110px'
  }];
}

/** Рисует маршрут участками: пройденные — серые, текущий — зелёный, впереди — синие со стрелками. */
function drawRouteLegs(route, valid) {
  const parts = splitPathByLegs(route, valid.length);
  if (!parts) {
    // Не смогли разрезать — рисуем одной линией, как раньше
    state.gRouteOverlays.push(new google.maps.Polyline({
      path: route.path, geodesic: true, map: state.gmap, ...LINE_STYLE.future, icons: arrowIcons(LINE_STYLE.future.strokeColor)
    }));
    return;
  }
  const currentIdx = valid.findIndex(s => !s.done);
  parts.forEach((part, i) => {
    if (part.length < 2) return;
    const kind = valid[i].done ? 'passed' : (i === currentIdx ? 'current' : 'future');
    const style = LINE_STYLE[kind];
    state.gRouteOverlays.push(new google.maps.Polyline({
      path: part,
      geodesic: true,
      map: state.gmap,
      clickable: false,
      ...style,
      strokeOpacity: route.approximate && kind !== 'passed' ? style.strokeOpacity * 0.85 : style.strokeOpacity,
      icons: kind === 'passed' ? [] : arrowIcons(style.strokeColor)
    }));
  });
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
  const valid = [];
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

  // Номер берём из полного списка, даже если у предыдущей точки нет координат.
  steps.forEach((st, idx) => {
    if (!isValidLatLng(st.lat, st.lng)) return;
    valid.push(st);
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
      label: { text: isFinish ? '🏁' : (st.done ? '✓' : String(idx + 1)), color: '#ffffff', fontWeight: 'bold', fontSize: '12px' },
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
      // Время считаем в момент нажатия — оно всегда свежее.
      const fc = st.done ? null : forecastForStep(st);
      const etaBlock = st.done
        ? (st.doneAt ? `<div style="margin-top:3px; color:#6b7280 !important; font-size:12px;">✓ Выполнено в ${esc(clockLabel(st.doneAt))}</div>` : '')
        : (fc ? `<div style="margin-top:3px; color:#059669 !important; font-weight:700; font-size:12px;">${esc(etaText(fc))}</div>` : '');
      const nameBlock = st.clientName ? `<div style="margin-top:3px; color:#111827 !important; font-weight:600; font-size:12px;">👤 ${esc(st.clientName)}</div>` : '';
      const mgrBlock = st.managerName ? `<div style="margin-top:3px; color:#2563eb !important; font-weight:600; font-size:12px;">💼 Менеджер: ${esc(st.managerName)}</div>` : '';
      const extraNote = st.note ? `<div style="margin-top:4px; color:#b45309 !important; font-weight:600;">🔑 ${esc(st.note)}</div>` : '';
      const phoneBlock = phone
        ? `<div style="margin-top:6px; display:flex; gap:6px; flex-wrap:wrap;"><button type="button" data-act="openChat" data-phone="${esc(phone)}" style="padding:4px 8px; border:none; border-radius:5px; background:#0ea5e9; color:#fff !important; font-size:12px; cursor:pointer;">✈️ Чат</button><button type="button" data-act="copy" data-text="${esc(phone)}" style="padding:4px 8px; border:none; border-radius:5px; background:#059669; color:#fff !important; font-size:12px; cursor:pointer;">📞 Скопировать номер</button></div>`
        : '';
      state.sharedInfoWindow.setContent(`
        <div style="color:#111827 !important; font-size:13px; max-width:240px; line-height:1.35;">
          <div style="font-weight:700; color:#111827 !important;">${idx + 1}. ${esc(st.title)}</div>
          ${etaBlock}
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
    drawRouteLegs(route, valid);
    lastRouteBounds = bounds;
    if (fitMap) {
      if (mapIsVisible()) state.gmap.fitBounds(bounds, 45);
      else pendingRouteFit = true; // подгоним, когда откроют карту
    }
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
