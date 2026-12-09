import { CONFIG } from './config.js';
import {
  state, sbRest, getToday, haptic, canManageRoute, isPickupOnlyTask,
  getManagerDisplayName
} from './state.js';
import { esc, toNumber, haversineDist, normalizeUaPhone, isValidLatLng } from './utils.js';
import { notify } from './notify.js';

let mapRedrawCallback = null;
let clearMapOverlaysCallback = null;

export function registerRouteCallbacks({ onRedrawMap, onClearOverlays }) {
  mapRedrawCallback = onRedrawMap;
  clearMapOverlaysCallback = onClearOverlays;
}

const myId = () => Number(state.currentUser?.telegram_id);
const setText = (id, text) => {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
};

/** Маршрут, который показан и принадлежит текущему пользователю (его можно менять и сохранять). */
export function isOwnRoute() {
  return state.builtRouteSteps.length > 0 && Number(state.routeOwnerId) === myId();
}

function hasTodayRoute(d) {
  return Boolean(
    d && d.route_data && d.route_data.date === getToday() &&
    Array.isArray(d.route_data.steps) && d.route_data.steps.length > 0
  );
}

/** Все заказы, которые относятся к шагу маршрута. */
function stepOrderIds(st) {
  if (Array.isArray(st.orderIds)) return st.orderIds.map(Number);
  return st.orderId ? [Number(st.orderId)] : [];
}

function activeOrderIdSet() {
  return new Set(state.orders.map(o => Number(o.id)));
}

/** Шаг актуален, если хотя бы один его заказ ещё существует. Шаги без привязки к заказам оставляем. */
function isStepAlive(st, activeIds) {
  const ids = stepOrderIds(st);
  if (ids.length === 0) return true;
  return ids.some(id => activeIds.has(id));
}

/** Ключ шага, по которому понимаем, что это та же точка после пересчёта. */
function stepKey(st) {
  if (st.type === 'warehouse') return `wh:${Number(st.warehouseId)}`;
  if (st.type === 'client') return `ord:${Number(st.orderId)}`;
  return `other:${st.type}`;
}

/** Закреплённые вручную точки: ключ и место в маршруте. */
function getRoutePins() {
  return state.builtRouteSteps
    .filter(s => s.pinned && s.type !== 'finish')
    .map(s => ({ key: stepKey(s), pos: Number(s.pinPos) || 1 }));
}

/**
 * Ставит закреплённые точки на их места, остальные точки заполняют пустые места
 * в порядке, который посчитал алгоритм.
 */
function applyPins(steps, pins) {
  if (!pins.length) return steps;
  const posByKey = new Map(pins.map(p => [p.key, p.pos]));
  const fixed = [];
  const free = [];
  steps.forEach(st => {
    const key = stepKey(st);
    if (posByKey.has(key)) fixed.push({ ...st, pinned: true, pinPos: posByKey.get(key) });
    else free.push(st);
  });

  const result = new Array(steps.length).fill(null);
  fixed.sort((a, b) => a.pinPos - b.pinPos).forEach(st => {
    let idx = Math.min(Math.max(st.pinPos - 1, 0), result.length - 1);
    while (idx < result.length && result[idx] !== null) idx++;
    if (idx >= result.length) idx = result.findIndex(x => x === null);
    result[idx] = st;
  });

  let fi = 0;
  for (let i = 0; i < result.length; i++) {
    if (result[i] === null) result[i] = free[fi++];
  }
  return result;
}

/** Проверяет, что точка доставки не стоит раньше склада, с которого нужно забрать товар. */
function checkPinnedDependencies(steps) {
  const warnings = [];
  const seenWh = new Set();
  steps.forEach(st => {
    if (st.type === 'warehouse') seenWh.add(Number(st.warehouseId));
    if (st.type === 'client' && st.orderId) {
      const order = state.orders.find(o => Number(o.id) === Number(st.orderId));
      const missing = (order?.warehouse_ids || [])
        .map(Number)
        .filter(id => state.warehouses.some(w => Number(w.id) === id) && !seenWh.has(id));
      if (missing.length) {
        warnings.push(`Точка «${st.rawAddress || ''}» стоит раньше склада, с которого нужно забрать товар`);
      }
    }
  });
  return warnings;
}

/**
 * Шаги маршрута водителя, которые ещё актуальны.
 * Шаги, чьих заказов уже нет, не показываем.
 */
function liveRouteSteps(driver) {
  if (!hasTodayRoute(driver)) return [];
  const steps = driver.route_data.steps;
  if (!state.ordersLoaded) return steps;
  const active = activeOrderIdSet();
  return steps.filter(st => isStepAlive(st, active));
}

function buildRoutePayload() {
  if (!state.builtRouteSteps.length) return null;
  let steps = state.builtRouteSteps;
  if (state.ordersLoaded) {
    const active = activeOrderIdSet();
    steps = steps.filter(st => isStepAlive(st, active));
  }
  return {
    date: getToday(),
    start: state.activeRouteStart,
    steps,
    stats: state.activeRouteStats,
    updatedAt: new Date().toISOString()
  };
}

/** Значение route_data для записи своей точки. undefined — поле не трогать. */
export function getOwnRoutePayload() {
  if (!isOwnRoute()) return undefined;
  return buildRoutePayload();
}

/** Сохраняет маршрут в свою строку driver_locations. Чужой маршрут никогда не переписывается. */
export async function syncRouteToCloud() {
  if (!state.currentUser) return;
  const me = myId();
  if (state.routeOwnerId !== null && Number(state.routeOwnerId) !== me) return;

  const payload = buildRoutePayload();
  const existing = state.driverLocations.find(d => Number(d.driver_id) === me);

  if (existing) {
    await sbRest(`driver_locations?driver_id=eq.${me}`, {
      method: 'PATCH',
      body: JSON.stringify({ route_data: payload })
    });
    existing.route_data = payload;
  } else if (payload) {
    const row = {
      driver_id: me,
      driver_name: state.currentUser.full_name,
      lat: state.lastKnownCoords?.latitude ?? state.activeRouteStart?.lat ?? CONFIG.DEFAULT_START.lat,
      lng: state.lastKnownCoords?.longitude ?? state.activeRouteStart?.lng ?? CONFIG.DEFAULT_START.lng,
      speed: 0,
      is_online: false,
      route_data: payload,
      updated_at: new Date().toISOString()
    };
    await sbRest('driver_locations?on_conflict=driver_id', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([row])
    });
    state.driverLocations.push(row);
  }
}

/** Сбрасывает локальный маршрут (без записи в БД). */
export function resetLocalRoute() {
  state.builtRouteSteps = [];
  state.activeRouteStart = null;
  state.activeRouteStats = '';
  state.activeRouteDate = null;
  state.routeOwnerId = null;
  state.lastRouteKey = null;
  clearMapOverlaysCallback?.();
  renderRouteUI();
}

/** Сбрасывает маршрут у всех водителей в БД и локально (для «Очистить всё»). */
export async function clearAllRoutes() {
  await sbRest('driver_locations?route_data=not.is.null', {
    method: 'PATCH',
    body: JSON.stringify({ route_data: null })
  });
  state.driverLocations.forEach(d => { d.route_data = null; });
  resetLocalRoute();
}

/**
 * Подтягивает маршрут из driver_locations.
 * Приоритет — свой маршрут; чужой показываем только для просмотра.
 */
export function hydrateSharedRouteFromDrivers() {
  if (state.routeBusy) return;

  const me = myId();
  const withRoute = state.driverLocations.filter(d => liveRouteSteps(d).length > 0);
  const source = withRoute.find(d => Number(d.driver_id) === me) || withRoute[0] || null;

  if (!source) {
    if (state.builtRouteSteps.length || state.routeOwnerId !== null) resetLocalRoute();
    return;
  }

  const rd = source.route_data;
  const steps = liveRouteSteps(source);
  const key = JSON.stringify([
    source.driver_id, rd.date,
    steps.map(s => [s.type, s.lat, s.lng, Boolean(s.done), s.orderId ?? null, Boolean(s.pinned), s.pinPos ?? null])
  ]);
  if (key === state.lastRouteKey) return; // ничего не изменилось — не перерисовываем карту

  state.lastRouteKey = key;
  state.builtRouteSteps = steps.map(s => ({ ...s }));
  state.activeRouteStart = rd.start || CONFIG.DEFAULT_START;
  state.activeRouteStats = rd.stats || '';
  state.activeRouteDate = rd.date;
  state.routeOwnerId = Number(source.driver_id);

  renderRouteUI();
  mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, false);
}

/** Удаляет из маршрута шаги, чьи заказы больше не существуют. Возвращает true, если что-то удалено. */
export function pruneRouteToOrders() {
  if (!isOwnRoute()) return false;
  const active = activeOrderIdSet();
  const before = state.builtRouteSteps.length;
  state.builtRouteSteps = state.builtRouteSteps.filter(st => isStepAlive(st, active));
  return state.builtRouteSteps.length !== before;
}

/** Сохраняет изменённый свой маршрут и обновляет экран и карту. */
export async function commitRouteChange({ fit = false } = {}) {
  await syncRouteToCloud();
  renderRouteUI();
  if (state.activeRouteStart && state.builtRouteSteps.length) {
    mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, fit);
  }
}

/** Показывает или скрывает блок маршрута в зависимости от роли и наличия шагов. */
export function renderRouteUI() {
  const has = state.builtRouteSteps.length > 0;
  const visible = has && canManageRoute();
  document.getElementById('route-summary-bar')?.classList.toggle('active', visible);
  const container = document.getElementById('route-result-container');
  if (container) container.style.display = visible ? 'block' : 'none';
  if (visible) {
    setText('route-stats-inline', state.activeRouteStats);
    setText('map-route-stats', state.activeRouteStats);
    renderRouteStepsList();
  }
}

function getStartCoordinates() {
  return new Promise((resolve) => {
    const val = document.getElementById('start-point-select')?.value || 'default';
    if (val.startsWith('wh_')) {
      const id = parseInt(val.slice(3), 10);
      const wh = state.warehouses.find(w => Number(w.id) === id);
      if (wh) return resolve({ lat: wh.lat, lng: wh.lng, label: wh.name });
    }
    if (val === 'gps' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: 'Текущая позиция' }),
        () => resolve({ ...CONFIG.DEFAULT_START }),
        { timeout: 4000 }
      );
    } else {
      resolve({ ...CONFIG.DEFAULT_START });
    }
  });
}

function getSelectedEndPoint() {
  const val = document.getElementById('end-point-select')?.value || 'none';
  if (val === 'home' && CONFIG.END_POINTS?.home) return CONFIG.END_POINTS.home;
  if (val === 'office' && CONFIG.END_POINTS?.office) return CONFIG.END_POINTS.office;
  return null;
}

/** Пересчитывает подписи и номера точек по текущему порядку шагов. */
function relabelRouteSteps() {
  const steps = state.builtRouteSteps;
  const numByOrder = new Map();

  steps.forEach((st, idx) => {
    if (st.type === 'client' && st.orderId) {
      const num = idx + 1;
      numByOrder.set(Number(st.orderId), num);
      st.title = `Доставка (точка №${num}): ${st.rawAddress || ''}`;
    }
  });

  steps.forEach(st => {
    if (st.type === 'warehouse' && st.warehouseId) {
      const whId = Number(st.warehouseId);
      const linked = state.orders.filter(o =>
        (o.status !== 'delivered' || isPickupOnlyTask(o)) &&
        (o.warehouse_ids || []).map(Number).includes(whId)
      );
      const labels = linked.map(o => {
        if (isPickupOnlyTask(o)) {
          const mgr = getManagerDisplayName(o.manager_id);
          const what = `${o.note || 'в машину'}${mgr ? ` • ${mgr}` : ''}`;
          return o.np_send === true ? `📮 На отправку НП (${what})` : `📦 На завтра (${what})`;
        }
        const num = numByOrder.get(Number(o.id));
        const short = (o.address || '').split(',')[0];
        return num ? `точка №${num} (${short})` : short;
      });
      st.subtitle = labels.length > 0 ? `Назначение: ${labels.join(', ')}` : 'Забор товара';
    }
  });
}

/** Передвигает точку вверх (dir = -1) или вниз (dir = 1). Точка закрепляется на новом месте. */
export async function moveRouteStep(idx, dir) {
  if (!isOwnRoute()) return;
  const steps = state.builtRouteSteps;
  const j = idx + dir;
  if (j < 0 || j >= steps.length) return;
  if (steps[idx].type === 'finish' || steps[j].type === 'finish') return;

  [steps[idx], steps[j]] = [steps[j], steps[idx]];
  steps[j].pinned = true;
  steps[j].pinPos = j + 1;

  relabelRouteSteps();
  try {
    await commitRouteChange();
    haptic('select');
  } catch (err) {
    alert('Не удалось сохранить порядок: ' + err.message);
  }
}

/** Снимает все закрепления и пересчитывает маршрут заново. */
export async function resetRoutePins() {
  if (!isOwnRoute()) return;
  if (!confirm('Сбросить ручной порядок и пересчитать маршрут заново?')) return;
  state.builtRouteSteps.forEach(s => { delete s.pinned; delete s.pinPos; });
  await buildOptimalRoute();
}

// ---------- Порядок точек ----------

/** Длина маршрута по прямой: старт → все точки → финиш (если выбран). */
function routeLength(seq, startPos, endPoint) {
  let total = 0;
  let prev = startPos;
  seq.forEach(nd => {
    total += haversineDist(prev.lat, prev.lng, nd.lat, nd.lng);
    prev = nd;
  });
  if (endPoint) total += haversineDist(prev.lat, prev.lng, endPoint.lat, endPoint.lng);
  return total;
}

/** Клиент (и отправка НП) не стоит раньше всех своих складов. */
function isFeasibleOrder(seq) {
  const done = new Set();
  for (const nd of seq) {
    if (nd.type === 'warehouse') {
      done.add(Number(nd.warehouseId));
    } else if ((nd.requiredWhIds || []).some(id => !done.has(id))) {
      return false;
    }
  }
  return true;
}

/**
 * Сколько км добавит точка node, если вставить её в готовый порядок seq наилучшим образом
 * (не раньше последнего нужного ей склада). Быстрая оценка для отбора отделений НП.
 */
function cheapestInsertionKm(seq, startPos, endPoint, node) {
  const required = new Set(node.requiredWhIds || []);
  let minIdx = 0;
  seq.forEach((nd, i) => {
    if (nd.type === 'warehouse' && required.has(Number(nd.warehouseId))) minIdx = i + 1;
  });
  const pts = [startPos, ...seq, ...(endPoint ? [endPoint] : [])];
  let best = Infinity;
  for (let i = minIdx; i <= seq.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    let add = haversineDist(a.lat, a.lng, node.lat, node.lng);
    if (b) add += haversineDist(node.lat, node.lng, b.lat, b.lng) - haversineDist(a.lat, a.lng, b.lat, b.lng);
    best = Math.min(best, add);
  }
  return best;
}

const NP_CANDIDATES = 5; // сколько ближайших к маршруту отделений НП проверять полным пересчётом

/** Улучшает порядок: разворот участков (2-opt) и перенос одной точки. Закреплённые точки не двигаются. */
function improveOrder(seq, startPos, endPoint) {
  let best = seq.slice();
  let bestLen = routeLength(best, startPos, endPoint);
  const n = best.length;

  const hasPinBetween = (arr, a, b) => {
    for (let k = Math.min(a, b); k <= Math.max(a, b); k++) {
      if (arr[k].pinned) return true;
    }
    return false;
  };

  let improved = true;
  let guard = 0;
  while (improved && guard < 50) {
    guard++;
    improved = false;

    // 2-opt: разворачиваем участок между двумя точками
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        if (hasPinBetween(best, i, j)) continue;
        const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        if (!isFeasibleOrder(cand)) continue;
        const len = routeLength(cand, startPos, endPoint);
        if (len < bestLen - 1e-6) {
          best = cand;
          bestLen = len;
          improved = true;
        }
      }
    }

    // Перенос одной точки на другое место
    for (let i = 0; i < n; i++) {
      if (best[i].pinned) continue;
      for (let j = 0; j < n; j++) {
        if (j === i || hasPinBetween(best, i, j)) continue;
        const cand = best.slice();
        const [moved] = cand.splice(i, 1);
        cand.splice(j, 0, moved);
        if (!isFeasibleOrder(cand)) continue;
        const len = routeLength(cand, startPos, endPoint);
        if (len < bestLen - 1e-6) {
          best = cand;
          bestLen = len;
          improved = true;
          break;
        }
      }
    }
  }
  return best;
}

/**
 * Порядок всех точек: жадно от старта (склад раньше своих клиентов),
 * затем закреплённые точки ставятся на свои места и порядок улучшается.
 */
function planStepOrder(nodes, startPos, endPoint, pins) {
  const remaining = [...nodes];
  const seq = [];
  const done = new Set();
  let cur = startPos;

  while (remaining.length) {
    let bestIdx = -1;
    let best = Infinity;
    remaining.forEach((nd, idx) => {
      if ((nd.requiredWhIds || []).some(id => !done.has(id))) return;
      const d = haversineDist(cur.lat, cur.lng, nd.lat, nd.lng);
      if (d < best) {
        best = d;
        bestIdx = idx;
      }
    });
    if (bestIdx < 0) break;
    const nd = remaining.splice(bestIdx, 1)[0];
    seq.push(nd);
    if (nd.type === 'warehouse') done.add(Number(nd.warehouseId));
    cur = nd;
  }

  const withPins = applyPins(seq, pins);
  return improveOrder(withPins, startPos, endPoint);
}

export async function buildOptimalRoute() {
  if (!canManageRoute()) {
    alert('Строить маршрут может водитель или администратор.');
    return;
  }
  const activeTasks = state.orders.filter(o => o.status !== 'delivered');
  if (activeTasks.length === 0) {
    alert('Нет активных задач на сегодня.');
    return;
  }

  const pins = getRoutePins();
  // Склады, которые водитель уже отметил «Выполнено» в своём сегодняшнем маршруте.
  // При пересчёте посреди дня на них не нужно ехать второй раз.
  const visitedWhIds = new Set(
    (isOwnRoute() && state.activeRouteDate === getToday())
      ? state.builtRouteSteps
          .filter(s => s.type === 'warehouse' && s.done)
          .map(s => Number(s.warehouseId))
      : []
  );
  const btn = document.getElementById('build-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Считаю маршрут...';
  state.routeBusy = true;

  try {
    const startPos = await getStartCoordinates();
    const endPoint = getSelectedEndPoint();

    // Склады, которых уже нет в базе, не учитываем (иначе заказы «зависают» и молча пропадают).
    const knownWh = new Map(state.warehouses.map(w => [Number(w.id), w]));
    const usableWhIds = (o) => (o.warehouse_ids || []).map(Number).filter(id => knownWh.has(id));
    const missingWhCount = activeTasks.filter(
      o => (o.warehouse_ids || []).some(id => !knownWh.has(Number(id)))
    ).length;

    const requiredWhIds = new Set();
    activeTasks.forEach(o => usableWhIds(o).forEach(id => requiredWhIds.add(id)));

    const skipped = [];
    const pendingOrders = [];
    const pickupTasksByWh = new Map();

    activeTasks.forEach((o, i) => {
      if (isPickupOnlyTask(o)) {
        const whIds = usableWhIds(o);
        if (whIds.length === 0) { skipped.push(o); return; }
        whIds.forEach(id => {
          if (!pickupTasksByWh.has(id)) pickupTasksByWh.set(id, []);
          pickupTasksByWh.get(id).push(o);
        });
      } else if (!isValidLatLng(o.lat, o.lng)) {
        skipped.push(o);
      } else {
        pendingOrders.push({ ...o, orderNum: i + 1 });
      }
    });

    // Узлы маршрута: один склад = одна точка, один клиент = одна точка
    const nodes = [];
    const visitedSteps = []; // уже пройденные склады: идут в начало маршрута отмеченными

    [...requiredWhIds].forEach(id => {
      const wh = knownWh.get(id);
      const linkedPickupTasks = pickupTasksByWh.get(id) || [];
      const linkedTasks = activeTasks.filter(o => usableWhIds(o).includes(id));
      // Забор для отправки НП закрывается не на складе, а в отделении Новой почты.
      const singlePickupOrderId = (linkedPickupTasks.length === 1 && linkedTasks.length === 1 &&
        linkedPickupTasks[0].np_send !== true)
        ? linkedPickupTasks[0].id
        : null;

      const visited = visitedWhIds.has(id);
      (visited ? visitedSteps : nodes).push({
        type: 'warehouse',
        warehouseId: id,
        orderId: singlePickupOrderId,
        orderIds: linkedTasks.map(o => Number(o.id)),
        title: wh.is_np ? `Забрать на Новой почте: ${wh.name}` : `Забрать товар: ${wh.name}`,
        isNp: wh.is_np === true,
        subtitle: '',
        note: wh.note || '',
        phone: wh.phone || '',
        managerName: '',
        lat: wh.lat,
        lng: wh.lng,
        done: visited
      });
    });

    pendingOrders.forEach(ord => {
      nodes.push({
        type: 'client',
        orderId: ord.id,
        orderIds: [Number(ord.id)],
        rawAddress: ord.address,
        title: `Доставка №${ord.orderNum}: ${ord.address}`,
        subtitle: ord.note || 'Отдать заказ клиенту',
        note: '',
        phone: ord.client_phone || '',
        managerName: getManagerDisplayName(ord.manager_id),
        lat: ord.lat,
        lng: ord.lng,
        done: false,
        // Товар с уже пройденных складов в машине — клиента можно ставить в любое место.
        requiredWhIds: usableWhIds(ord).filter(id => !visitedWhIds.has(id))
      });
    });

    // Закрепления считались по всему маршруту; пройденные склады стоят в начале,
    // поэтому места остальных точек сдвигаем на их количество.
    const shift = visitedSteps.length;
    const planPins = pins
      .filter(p => !visitedSteps.some(v => stepKey(v) === p.key))
      .map(p => ({ ...p, pos: Math.max(1, p.pos - shift) }));

    // Отправка Новой почтой: забранный товар везём в отделение НП, выбранное по пути.
    const npTasks = activeTasks.filter(o =>
      isPickupOnlyTask(o) && o.np_send === true && usableWhIds(o).length > 0
    );
    const npBranches = state.warehouses.filter(w => w.is_np === true && isValidLatLng(w.lat, w.lng));
    let npWarning = '';
    let npTemplate = null;
    if (npTasks.length && !npBranches.length) {
      npWarning = `${npTasks.length} посылок(ки) для Новой почты: в базе складов нет отделений НП — добавь склад с галочкой «📮 Отделение Новой почты»`;
    } else if (npTasks.length) {
      const npIds = npTasks.map(o => Number(o.id));
      const needWh = new Set();
      npTasks.forEach(o => usableWhIds(o).forEach(id => { if (!visitedWhIds.has(id)) needWh.add(id); }));
      npTemplate = {
        type: 'np_drop',
        orderId: null,
        orderIds: npIds,
        closeOrderIds: npIds, // при отметке «Выполнено» эти задачи закрываются
        isNp: true,
        subtitle: 'Сдать: ' + npTasks
          .map(o => `${o.np_size === 'large' ? '🛋️' : '📦'} ${o.note || 'посылка'}`)
          .join(', '),
        managerName: '',
        done: false,
        requiredWhIds: [...needWh]
      };
    }

    let planned;
    if (npTemplate) {
      // Отбираем несколько отделений с наименьшим крюком и для каждого считаем маршрут целиком.
      const base = planStepOrder(nodes, startPos, endPoint, planPins);
      const candidates = npBranches
        .map(b => {
          const node = {
            ...npTemplate,
            npBranchId: Number(b.id),
            title: `Отправить Новой почтой: ${b.name}`,
            note: b.note || '',
            phone: b.phone || '',
            lat: b.lat,
            lng: b.lng
          };
          return { node, cost: cheapestInsertionKm(base, startPos, endPoint, node) };
        })
        .sort((a, b) => a.cost - b.cost)
        .slice(0, NP_CANDIDATES);

      let bestLen = Infinity;
      candidates.forEach(({ node }) => {
        const plan = planStepOrder([...nodes, node], startPos, endPoint, planPins);
        if (plan.length !== nodes.length + 1) return;
        const len = routeLength(plan, startPos, endPoint);
        if (len < bestLen) {
          bestLen = len;
          planned = plan;
        }
      });
      if (!planned) throw new Error('не удалось упорядочить точки');
    } else {
      planned = planStepOrder(nodes, startPos, endPoint, planPins);
      if (planned.length !== nodes.length) {
        throw new Error('не удалось упорядочить точки');
      }
    }
    planned.forEach(s => {
      delete s.requiredWhIds;
      if (s.pinned) s.pinPos += shift;
    });
    const steps = [...visitedSteps, ...planned];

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

    state.builtRouteSteps = steps;
    relabelRouteSteps();
    state.activeRouteStart = startPos;
    state.activeRouteDate = getToday();
    state.routeOwnerId = myId();
    state.lastRouteKey = null;

    await syncRouteToCloud();
    await mapRedrawCallback?.(startPos, steps, true);
    renderRouteUI();
    haptic('success');

    const warnings = [];
    if (npWarning) warnings.push(npWarning);
    if (missingWhCount) warnings.push(`${missingWhCount} задач(и) ссылаются на удалённый склад — склад не учтён`);
    if (skipped.length) warnings.push(`${skipped.length} задач(и) не попали в маршрут (нет координат или склада)`);
    warnings.push(...checkPinnedDependencies(steps));
    if (warnings.length) alert('⚠️ ' + warnings.join('\n⚠️ '));
  } catch (err) {
    alert('Ошибка построения маршрута: ' + err.message);
  } finally {
    state.routeBusy = false;
    btn.disabled = false;
    btn.textContent = '🚀 Пересчитать маршрут';
  }
}

/** Заказы, которые нужно забрать на складе whId. Уже выданные доставки не учитываем, заборы на завтра учитываем. */
function orderIdsForWarehouse(whId) {
  const id = Number(whId);
  return state.orders
    .filter(o => (o.status !== 'delivered' || isPickupOnlyTask(o)) && (o.warehouse_ids || []).map(Number).includes(id))
    .map(o => Number(o.id));
}

/** Заказы, связанные с шагом маршрута. */
function orderIdsForStep(st) {
  if (st.type === 'warehouse') return orderIdsForWarehouse(st.warehouseId);
  return stepOrderIds(st);
}

/** Время в пути с учётом пробок (Google Routes API). Бросает ошибку, если недоступно. */
async function drivingMinutesGoogle(from, to) {
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': CONFIG.GOOGLE_MAPS_KEY,
      'X-Goog-FieldMask': 'routes.duration'
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
      departureTime: new Date(Date.now() + 60000).toISOString(),
      languageCode: 'uk'
    }),
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) throw new Error('Routes HTTP ' + res.status);
  const data = await res.json();
  const sec = parseInt(data.routes?.[0]?.duration, 10); // приходит строкой вида "1234s"
  if (!Number.isFinite(sec)) throw new Error('Routes: нет времени в ответе');
  return sec / 60;
}

/** Запасной вариант: OSRM (без учёта пробок). */
async function drivingMinutesOsrm(from, to) {
  const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`;
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error('OSRM HTTP ' + res.status);
  const data = await res.json();
  const sec = data.routes?.[0]?.duration;
  if (!Number.isFinite(sec)) throw new Error('OSRM: нет маршрута');
  return sec / 60;
}

/** Примерное время прибытия: Google с пробками → OSRM → прямая линия. */
async function estimateArrival(from, to) {
  let driveMin = null;
  try {
    driveMin = await drivingMinutesGoogle(from, to);
  } catch (e) {
    console.warn('Google Routes недоступен:', e.message);
  }
  if (driveMin === null) {
    try {
      driveMin = await drivingMinutesOsrm(from, to);
    } catch (e) {
      console.warn('OSRM недоступен:', e.message);
    }
  }
  if (driveMin === null) {
    const km = haversineDist(from.lat, from.lng, to.lat, to.lng) * 1.3;
    driveMin = (km / 25) * 60;
  }

  const minutes = Math.max(3, Math.round(driveMin) + 3); // +3 минуты на остановку
  const eta = new Date(Date.now() + minutes * 60000).toLocaleTimeString('uk-UA', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Kiev'
  });
  return { minutes, eta };
}

/** Уведомление о выполненной точке и о следующей точке с примерным временем. */
async function notifyPointDone(idx) {
  const st = state.builtRouteSteps[idx];
  const nextStep = state.builtRouteSteps
    .slice(idx + 1)
    .find(s => !s.done && s.type !== 'finish' && isValidLatLng(s.lat, s.lng));

  let next = null;
  if (nextStep) {
    const { minutes, eta } = await estimateArrival(st, nextStep);
    next = {
      title: nextStep.title,
      order_ids: orderIdsForStep(nextStep),
      minutes,
      eta
    };
  }

  notify('point_done', null, myId(), {
    kind: st.type === 'warehouse' ? 'warehouse' : 'client',
    title: st.title,
    order_ids: orderIdsForStep(st),
    next
  });
}

export async function toggleStepDone(idx) {
  const st = state.builtRouteSteps[idx];
  if (!st || !isOwnRoute()) return;

  const next = !st.done;
  state.routeBusy = true;
  try {
    // Какие задачи закрывает этот шаг: одна (orderId) или несколько (отправка НП).
    const closeIds = Array.isArray(st.closeOrderIds)
      ? st.closeOrderIds.map(Number).filter(Number.isFinite)
      : (st.orderId ? [Number(st.orderId)] : []);
    if (closeIds.length) {
      await sbRest(`orders?id=in.(${closeIds.join(',')})`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next ? 'delivered' : 'new' })
      });
      state.orders
        .filter(o => closeIds.includes(Number(o.id)))
        .forEach(o => { o.status = next ? 'delivered' : 'new'; });
    }
    st.done = next;
    await syncRouteToCloud();
    haptic('light');
    if (next && st.type !== 'finish') notifyPointDone(idx).catch(e => console.warn('notify:', e));
    if (next) window.onDriverActionLocation?.('шаг выполнен', { lat: st.lat, lng: st.lng });
  } catch (err) {
    alert('Не удалось сохранить отметку: ' + err.message);
  } finally {
    state.routeBusy = false;
  }
  renderRouteUI();
  if (state.activeRouteStart) mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, false);
}

/** Завершает свой маршрут: убирает его в базе и на экране. Задачи остаются в списке. */
export async function finishMyRoute() {
  if (!isOwnRoute()) return;
  if (!confirm('Завершить маршрут? Маршрут уберётся у всех. Задачи останутся в списке.')) return;

  const me = myId();
  try {
    await sbRest(`driver_locations?driver_id=eq.${me}`, {
      method: 'PATCH',
      body: JSON.stringify({ route_data: null })
    });
    const row = state.driverLocations.find(d => Number(d.driver_id) === me);
    if (row) row.route_data = null;
    resetLocalRoute();
    haptic('success');
  } catch (err) {
    alert('Не удалось завершить маршрут: ' + err.message);
  }
}

// Функции, которые вызываются из onclick в HTML
window.finishMyRoute = finishMyRoute;
window.moveRouteStep = moveRouteStep;
window.resetRoutePins = resetRoutePins;

/** Следующая точка для конкретного водителя — по его собственному маршруту, а не по маршруту этого устройства. */
export function getNextTargetForDriver(driver) {
  const next = liveRouteSteps(driver).find(
    st => !st.done && st.type !== 'finish' && isValidLatLng(st.lat, st.lng)
  );
  if (next) return { lat: next.lat, lng: next.lng, title: next.title };

  const lat = toNumber(driver?.lat);
  const lng = toNumber(driver?.lng);
  if (!isValidLatLng(lat, lng)) return null;

  let nearest = null;
  let minDist = Infinity;
  state.orders
    .filter(o => o.status !== 'delivered' && !isPickupOnlyTask(o) && isValidLatLng(o.lat, o.lng))
    .forEach(o => {
      const d = haversineDist(lat, lng, o.lat, o.lng);
      if (d < minDist) {
        minDist = d;
        nearest = { lat: o.lat, lng: o.lng, title: o.address };
      }
    });
  return nearest;
}

export function findEnRouteWarehouses(driver, radiusKm = 10) {
  const dLat = toNumber(driver?.lat);
  const dLng = toNumber(driver?.lng);
  if (!isValidLatLng(dLat, dLng)) return { list: [], nextTarget: null };

  const nextTarget = getNextTargetForDriver(driver);
  const directDistToTarget = nextTarget
    ? haversineDist(dLat, dLng, nextTarget.lat, nextTarget.lng)
    : 0;

  const candidates = state.warehouses
    .filter(w => isValidLatLng(w.lat, w.lng))
    .map(w => {
      const distFromDriver = haversineDist(dLat, dLng, w.lat, w.lng);
      if (distFromDriver > radiusKm) return null;

      let detourKm = 0;
      if (nextTarget && directDistToTarget > 0.5) {
        const distWhToTarget = haversineDist(w.lat, w.lng, nextTarget.lat, nextTarget.lng);
        detourKm = Math.max(0, distFromDriver + distWhToTarget - directDistToTarget);
        const maxAllowedDetour = Math.max(3.5, radiusKm * 0.6);
        if (detourKm > maxAllowedDetour) return null;
      }

      const score = nextTarget ? (detourKm * 1.5 + distFromDriver * 0.5) : distFromDriver;
      return { ...w, distFromDriver, detourKm, score };
    })
    .filter(Boolean);

  candidates.sort((a, b) => a.score - b.score);
  return { list: candidates, nextTarget };
}

export function renderRouteStepsList() {
  const container = document.getElementById('route-steps-list');
  const gmapsBox = document.getElementById('gmaps-links-container');
  if (!container) return;

  const own = isOwnRoute();
  const lastIdx = state.builtRouteSteps.length - 1;
  let banner = '';
  if (!own) {
    const owner = state.driverLocations.find(d => Number(d.driver_id) === Number(state.routeOwnerId));
    banner = `<div style="font-size:12px; color:#6b7280; background:rgba(128,128,128,0.08); padding:8px 12px; border-radius:8px; margin-bottom:10px;">👀 Маршрут водителя ${esc(owner?.driver_name || '')} — только просмотр</div>`;
  }

  container.innerHTML = banner + state.builtRouteSteps.map((st, idx) => {
    const isFinish = st.type === 'finish';
    const isClient = st.type === 'client';
    const isNpDrop = st.type === 'np_drop';
    const icon = isFinish ? '🏁' : (isNpDrop ? '📮' : (st.type === 'warehouse' ? (st.isNp ? '📮' : '🏭') : '🏠'));
    const badgeClass = isClient ? 'step-client' : 'step-wh';
    const badgeStyle = isFinish ? 'background:#f59e0b;' : (isNpDrop ? 'background:#dc2626;' : '');
    const phone = normalizeUaPhone(st.phone);

    const managerRow = st.managerName
      ? `<div style="font-size:11px; color:#2563eb; font-weight:600; margin-top:2px;">💼 Менеджер: ${esc(st.managerName)}</div>`
      : '';

    const pinBadge = st.pinned
      ? `<span style="display:inline-block; font-size:11px; color:#b45309; font-weight:700; margin-left:6px;">📌 закреплено</span>`
      : '';

    let contacts = '';
    if (phone) {
      contacts = `
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:5px;">
          <button type="button" class="wh-btn wh-btn-map" style="padding:4px 8px; font-size:11px;" data-act="openChat" data-phone="${esc(phone)}">✈️ Чат</button>
          <button type="button" class="wh-btn wh-btn-map" style="padding:4px 8px; font-size:11px;" data-act="copy" data-text="${esc(phone)}">📞 Скопировать номер</button>
          ${isClient ? `<button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" data-act="openReq" data-phone="${esc(phone)}">💳 Отправить реквизиты</button>` : ''}
        </div>`;
    } else if (isClient) {
      contacts = `<div style="margin-top:5px;"><button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" data-act="openReq" data-phone="">💳 Реквизиты</button></div>`;
    }

    const moveButtons = (own && !isFinish)
      ? `<button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:12px;" onclick="window.moveRouteStep(${idx}, -1)" ${idx === 0 ? 'disabled' : ''}>⬆️</button>
         <button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:12px;" onclick="window.moveRouteStep(${idx}, 1)" ${(idx >= lastIdx - 1 && state.builtRouteSteps[idx + 1]?.type === 'finish') || idx === lastIdx ? 'disabled' : ''}>⬇️</button>`
      : '';

    return `
      <div class="route-step ${st.done ? 'done' : ''}">
        <div class="step-num ${badgeClass}" style="${badgeStyle}">${isFinish ? '🏁' : idx + 1}</div>
        <div class="step-body">
          <div class="step-title">${icon} ${esc(st.title)}${pinBadge}</div>
          ${managerRow}
          <div class="step-sub">${esc(st.subtitle)}</div>
          ${st.note ? `<div class="wh-note-badge" style="margin-top:4px;">🔑 ${esc(st.note)}</div>` : ''}
          ${contacts}
          <div class="step-actions">
            <button type="button" class="wh-btn wh-btn-nav" data-act="openNav" data-lat="${esc(st.lat)}" data-lng="${esc(st.lng)}">🧭 В навигатор</button>
            <button type="button" class="wh-btn ${st.done ? 'wh-btn-edit' : 'wh-btn-map'}" data-act="toggleStep" data-idx="${idx}" ${own ? '' : 'disabled'}>${st.done ? '↩️ Вернуть' : '✅ Выполнено'}</button>
            ${moveButtons}
          </div>
        </div>
      </div>`;
  }).join('');

  if (own && state.builtRouteSteps.some(s => s.pinned)) {
    container.insertAdjacentHTML('beforeend',
      `<button type="button" class="btn btn-outline" onclick="window.resetRoutePins()" style="margin-top:10px; width:100%;">↺ Сбросить ручной порядок</button>`);
  }

  if (own) {
    container.insertAdjacentHTML('beforeend',
      `<button type="button" class="btn btn-outline" onclick="window.finishMyRoute()" style="margin-top:10px; width:100%;">🏁 Завершить маршрут</button>`);
  }

  if (gmapsBox) {
    const valid = state.builtRouteSteps.filter(s => isValidLatLng(s.lat, s.lng));
    const chunks = [];
    for (let i = 0; i < valid.length; i += 9) chunks.push(valid.slice(i, i + 9));

    gmapsBox.innerHTML = chunks.map((chunk, cIdx) => {
      const dest = chunk[chunk.length - 1];
      const waypoints = chunk.slice(0, -1).map(s => `${s.lat},${s.lng}`).join('|');
      let url = `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}&travelmode=driving`;
      if (cIdx > 0) {
        // Начинаем часть с последней точки предыдущей части, а не с текущей позиции телефона.
        const prev = chunks[cIdx - 1][chunks[cIdx - 1].length - 1];
        url += `&origin=${prev.lat},${prev.lng}`;
      }
      if (waypoints) url += `&waypoints=${encodeURIComponent(waypoints)}`;
      const label = chunks.length > 1
        ? `🗺️ Открыть в Google Maps (Часть ${cIdx + 1} из ${chunks.length})`
        : '🗺️ Открыть весь маршрут в Google Maps';
      return `<button type="button" class="btn btn-primary" data-act="openUrl" data-url="${esc(url)}">${esc(label)}</button>`;
    }).join('');
  }
}
