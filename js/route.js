import { CONFIG } from './config.js';
import {
  state, sbRest, getToday, haptic, canManageRoute, isPickupOnlyTask,
  getManagerDisplayName, showToast, isPostponed
} from './state.js';
import { esc, toNumber, haversineDist, normalizeUaPhone, isValidLatLng } from './utils.js';
import { notify, sendRouteReport } from './notify.js';
import { forecastRoute, ensureDwellStats, etaText, clockLabel } from './eta.js';

let mapRedrawCallback = null;
let clearMapOverlaysCallback = null;
let ordersChangedCallback = null;

export function registerRouteCallbacks({ onRedrawMap, onClearOverlays, onOrdersChanged }) {
  mapRedrawCallback = onRedrawMap;
  clearMapOverlaysCallback = onClearOverlays;
  ordersChangedCallback = onOrdersChanged;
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

/** Задачи на сегодня: перенесённые на другой день в маршрут не попадают. */
function activeOrderIdSet() {
  return new Set(state.orders.filter(o => !o.archived_at && o.status !== 'cancelled' && !isPostponed(o)).map(o => Number(o.id)));
}

// Состав визита фиксируется при построении. Можно убрать заказ, но нельзя
// приписывать новому заказу уже совершённый заезд на тот же склад.
function trimSteps(steps) {
  const active = activeOrderIdSet();
  const filtered = steps.flatMap(st => {
    const ids = stepOrderIds(st);
    if (!ids.length) return [st];
    const remaining = ids.filter(id => active.has(id));
    if (!remaining.length) return [];
    if (remaining.length === ids.length &&
        (!st.closeOrderIds || st.closeOrderIds.every(id => remaining.includes(Number(id))))) return [st];
    const copy = { ...st, orderIds: remaining };
    if (copy.orderId && !remaining.includes(Number(copy.orderId))) copy.orderId = null;
    if (copy.closeOrderIds) copy.closeOrderIds = copy.closeOrderIds.filter(id => remaining.includes(Number(id)));
    if (copy.type === 'np_drop') copy.subtitle = npSubtitle(remaining);
    return [copy];
  });
  if (filtered.length === steps.length && filtered.every((st, i) => st === steps[i])) return steps;
  // Перенумеровываем копии, чтобы не менять исходный маршрут другого водителя.
  const updated = filtered.map(st => ({ ...st }));
  relabelRouteSteps(updated);
  return updated;
}

function npSubtitle(ids) {
  return 'Сдать: ' + ids.map(id => state.orders.find(o => Number(o.id) === id))
    .filter(Boolean).map(o => `${o.np_size === 'large' ? '🛋️' : '📦'} ${o.note || 'посылка'}`).join(', ');
}

function visitedFor(steps, orderId, warehouseId) {
  return steps.some(s => s.type === 'warehouse' && s.done &&
    Number(s.warehouseId) === Number(warehouseId) && stepOrderIds(s).includes(Number(orderId)));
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
    .filter(s => s.pinned && !s.done && s.type !== 'finish')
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
  const previous = [];
  steps.forEach(st => {
    if (st.type === 'warehouse') previous.push(st);
    if (st.type === 'client' && st.orderId) {
      const order = state.orders.find(o => Number(o.id) === Number(st.orderId));
      const missing = (order?.warehouse_ids || [])
        .map(Number)
        .filter(id => state.warehouses.some(w => Number(w.id) === id) &&
          !previous.some(s => Number(s.warehouseId) === id && stepOrderIds(s).includes(Number(order.id))));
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
  return trimSteps(steps);
}

function buildRoutePayload() {
  if (!state.builtRouteSteps.length) return null;
  const steps = state.ordersLoaded ? trimSteps(state.builtRouteSteps) : state.builtRouteSteps;
  return {
    date: getToday(),
    start: state.activeRouteStart,
    steps,
    stats: state.activeRouteStats,
    startedAt: state.routeStartedAt || null,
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
    const updated = await sbRest(`driver_locations?driver_id=eq.${me}&select=driver_id`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ route_data: payload })
    });
    if (!updated?.length) throw new Error('Маршрут не сохранён. Обнови данные водителя.');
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
  state.routeStartedAt = null;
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
    source.driver_id, rd.date, rd.startedAt,
    steps.map(s => [s.type, s.lat, s.lng, Boolean(s.done), s.orderId ?? null, s.orderIds, s.closeOrderIds,
      s.subtitle, Boolean(s.pinned), s.pinPos ?? null, s.arrivedAt ?? null])
  ]);
  if (key === state.lastRouteKey) return; // ничего не изменилось — не перерисовываем карту

  state.lastRouteKey = key;
  state.builtRouteSteps = steps.map(s => ({ ...s }));
  if (state.ordersLoaded) relabelRouteSteps();
  state.activeRouteStart = rd.start || CONFIG.DEFAULT_START;
  state.activeRouteStats = rd.stats || '';
  state.activeRouteDate = rd.date;
  state.routeStartedAt = Number(rd.startedAt) || null;
  state.routeOwnerId = Number(source.driver_id);

  renderRouteUI();
  mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, false);
}

/** Удаляет из маршрута шаги, чьи заказы больше не существуют. Возвращает true, если что-то удалено. */
export function pruneRouteToOrders() {
  if (!isOwnRoute()) {
    // Просмотр чужого маршрута обновляем только локально.
    if (state.routeOwnerId != null && state.builtRouteSteps.length) hydrateSharedRouteFromDrivers();
    return false;
  }
  const after = trimSteps(state.builtRouteSteps);
  if (after === state.builtRouteSteps) return false;
  state.builtRouteSteps = after;
  return true;
}

/** Сохраняет изменённый свой маршрут и обновляет экран и карту. */
export async function commitRouteChange({ fit = false } = {}) {
  await syncRouteToCloud();
  renderRouteUI();
  if (!state.builtRouteSteps.length) {
    clearMapOverlaysCallback?.();
  } else if (state.activeRouteStart) {
    mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, fit);
  }
}

/** Показывает или скрывает блок маршрута в зависимости от роли и наличия шагов. */
export function renderRouteUI() {
  const steps = state.builtRouteSteps;
  const has = steps.length > 0;
  const visible = has && canManageRoute();
  const own = isOwnRoute();

  document.getElementById('route-summary-bar')?.classList.toggle('active', visible);
  const container = document.getElementById('route-result-container');
  if (container) container.style.display = visible ? 'block' : 'none';

  // Параметры построения: когда часть пути пройдена, точка старта уже не важна.
  const hasDone = own && steps.some(s => s.done && s.type !== 'finish');
  const startGroup = document.getElementById('start-point-group');
  if (startGroup) startGroup.style.display = hasDone ? 'none' : 'block';
  const startHint = document.getElementById('start-point-hint');
  if (startHint) startHint.style.display = hasDone ? 'block' : 'none';
  const btn = document.getElementById('build-btn');
  if (btn && !btn.disabled) btn.textContent = (has && own) ? '🔄 Обновить маршрут' : '🚀 Построить маршрут';

  if (!visible) return;

  const points = steps.filter(s => s.type !== 'finish');
  const doneCount = points.filter(s => s.done).length;
  setText('route-progress-text', doneCount
    ? `Выполнено ${doneCount} из ${points.length}`
    : `Маршрут · ${points.length} ${plural(points.length, 'точка', 'точки', 'точек')}`);
  const bar = document.getElementById('route-progress-bar');
  if (bar) bar.style.width = points.length ? `${Math.round(doneCount / points.length * 100)}%` : '0%';
  setText('route-stats-inline', state.activeRouteStats);
  setText('map-route-stats', state.activeRouteStats || 'Маршрут построен');

  const outside = document.getElementById('route-outside-banner');
  if (outside) {
    const n = countTasksOutsideRoute();
    outside.innerHTML = n > 0
      ? `<div class="notice amber">
           <span class="notice-text">🆕 ${n} ${plural(n, 'новая задача', 'новые задачи', 'новых задач')} ещё не в маршруте</span>
           <button type="button" class="wh-btn wh-btn-nav" onclick="window.buildOptimalRoute()">Добавить</button>
         </div>`
      : '';
  }

  renderRouteStepsList();
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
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
function relabelRouteSteps(steps = state.builtRouteSteps) {
  const numByOrder = new Map();

  steps.forEach((st, idx) => {
    if (st.pinned) st.pinPos = idx + 1;
    if (st.type === 'client' && st.orderId) {
      const num = idx + 1;
      numByOrder.set(Number(st.orderId), num);
      st.title = `Доставка (точка №${num}): ${st.rawAddress || ''}`;
    }
  });

  steps.forEach(st => {
    if (st.type === 'warehouse' && st.warehouseId) {
      const ids = stepOrderIds(st);
      const linked = state.orders.filter(o => ids.includes(Number(o.id)) && !isPostponed(o));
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
  if (steps[idx].done || steps[j].done) return; // выполненные точки стоят на своих местах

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

// Клиента закрывает доставка, посылку — отделение НП. Для обычного
// забора проверяем все склады в момент отметки, даже при смене порядка.
function stepCloseIds(st) {
  if (st.type === 'warehouse') {
    const ids = stepOrderIds(st);
    return state.orders.filter(o => ids.includes(Number(o.id)) && isPickupOnlyTask(o) &&
      !o.np_send && !isPostponed(o) && (o.warehouse_ids || []).map(Number).includes(Number(st.warehouseId)))
      .map(o => Number(o.id));
  }
  if (Array.isArray(st.closeOrderIds)) return st.closeOrderIds.map(Number).filter(Number.isFinite);
  return st.orderId ? [Number(st.orderId)] : [];
}

/**
 * Выполненные точки своего сегодняшнего маршрута. При пересчёте они остаются на своих местах,
 * а новый порядок считается только для того, что осталось — начиная от последней выполненной точки.
 * Если задачу шага вернули в работу, шаг больше не считается выполненным.
 */
function getKeptDoneSteps() {
  if (!isOwnRoute() || state.activeRouteDate !== getToday()) return [];
  const byId = new Map(state.orders.map(o => [Number(o.id), o]));
  const steps = state.ordersLoaded ? trimSteps(state.builtRouteSteps) : state.builtRouteSteps;
  return steps
    .filter(st => {
      if (!st.done || st.type === 'finish') return false;
      if (st.type === 'warehouse') return true; // частичный забор тоже сохраняем
      return stepCloseIds(st).every(id => !byId.has(id) || byId.get(id).status === 'delivered');
    })
    .map(st => ({ ...st }));
}

function taskIncluded(o, steps) {
  const linked = steps.filter(st => stepOrderIds(st).includes(Number(o.id)));
  const warehouses = new Set(linked.filter(s => s.type === 'warehouse').map(s => Number(s.warehouseId)));
  if (!(o.warehouse_ids || []).every(id => warehouses.has(Number(id)))) return false;
  if (!isPickupOnlyTask(o)) return linked.some(s => s.type === 'client');
  return o.np_send ? linked.some(s => s.type === 'np_drop') : warehouses.size > 0;
}

/** Сколько активных задач ещё не попало целиком в показанный маршрут. */
export function countTasksOutsideRoute() {
  if (!isOwnRoute()) return 0;
  return state.orders.filter(o => o.status !== 'delivered' && !isPostponed(o) &&
    !taskIncluded(o, state.builtRouteSteps)).length;
}

/**
 * Строит или обновляет маршрут.
 * auto = true — вызов после добавления задачи: без лишних сообщений и без перемещения карты.
 */
export async function buildOptimalRoute({ auto = false } = {}) {
  if (state.routeBusy) {
    if (!auto) showToast('Дождись сохранения маршрута');
    return { ok: false };
  }
  if (!canManageRoute()) {
    if (!auto) alert('Строить маршрут может водитель или администратор.');
    return { ok: false };
  }
  const activeTasks = state.orders.filter(o => o.status !== 'delivered' && !isPostponed(o));
  if (activeTasks.length === 0) {
    if (!auto) alert('Нет активных задач на сегодня.');
    return { ok: false };
  }

  const pins = getRoutePins();
  const keptDone = getKeptDoneSteps();

  const btn = document.getElementById('build-btn');
  const btnLabel = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Считаю маршрут...';
  }
  state.routeBusy = true;

  try {
    // Старт маршрута на карте остаётся прежним, если часть пути уже пройдена.
    const startPos = (keptDone.length && state.activeRouteStart)
      ? state.activeRouteStart
      : await getStartCoordinates();
    const endPoint = getSelectedEndPoint();
    // Порядок оставшихся точек считаем от последней выполненной точки.
    const lastDone = [...keptDone].reverse().find(s => isValidLatLng(s.lat, s.lng));
    const planFrom = lastDone ? { lat: lastDone.lat, lng: lastDone.lng } : startPos;

    // Склады, которых уже нет в базе, не учитываем (иначе заказы «зависают» и молча пропадают).
    const knownWh = new Map(state.warehouses.map(w => [Number(w.id), w]));
    const usableWhIds = (o) => (o.warehouse_ids || []).map(Number).filter(id => knownWh.has(id));
    const pendingWhIds = o => usableWhIds(o).filter(id => !visitedFor(keptDone, o.id, id));
    const missingWhCount = activeTasks.filter(
      o => (o.warehouse_ids || []).some(id => !knownWh.has(Number(id)))
    ).length;

    const tasksByWarehouse = new Map();
    const skipped = [];
    const pendingOrders = [];
    activeTasks.forEach((o, i) => {
      if (isPickupOnlyTask(o)) {
        if (!usableWhIds(o).length) { skipped.push(o); return; }
      } else if (!isValidLatLng(o.lat, o.lng)) {
        skipped.push(o);
      } else {
        pendingOrders.push({ ...o, orderNum: i + 1 });
      }
      pendingWhIds(o).forEach(id => {
        if (!tasksByWarehouse.has(id)) tasksByWarehouse.set(id, []);
        tasksByWarehouse.get(id).push(o);
      });
    });

    const nodes = [];
    tasksByWarehouse.forEach((linkedTasks, id) => {
      const wh = knownWh.get(id);
      nodes.push({
        type: 'warehouse',
        warehouseId: id,
        orderId: null,
        orderIds: linkedTasks.map(o => Number(o.id)),
        title: wh.is_np ? `Забрать на Новой почте: ${wh.name}` : `Забрать товар: ${wh.name}`,
        isNp: wh.is_np === true,
        subtitle: '',
        note: wh.note || '',
        phone: wh.phone || '',
        managerName: '',
        lat: wh.lat,
        lng: wh.lng,
        done: false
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
        clientName: ord.client_name || '',
        managerName: getManagerDisplayName(ord.manager_id),
        lat: ord.lat,
        lng: ord.lng,
        done: false,
        requiredWhIds: pendingWhIds(ord)
      });
    });

    // Закрепления считались по всему маршруту; выполненные точки стоят в начале,
    // поэтому места остальных точек сдвигаем на их количество.
    const shift = keptDone.length;
    const planPins = pins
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
      npTasks.forEach(o => pendingWhIds(o).forEach(id => needWh.add(id)));
      npTemplate = {
        type: 'np_drop',
        orderId: null,
        orderIds: npIds,
        closeOrderIds: npIds, // при отметке «Выполнено» эти задачи закрываются
        isNp: true,
        subtitle: npSubtitle(npIds),
        managerName: '',
        done: false,
        requiredWhIds: [...needWh]
      };
    }

    let planned = [];
    if (npTemplate) {
      // Отбираем несколько отделений с наименьшим крюком и для каждого считаем маршрут целиком.
      const base = planStepOrder(nodes, planFrom, endPoint, planPins);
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
          return { node, cost: cheapestInsertionKm(base, planFrom, endPoint, node) };
        })
        .sort((a, b) => a.cost - b.cost)
        .slice(0, NP_CANDIDATES);

      let bestLen = Infinity;
      let found = null;
      candidates.forEach(({ node }) => {
        const plan = planStepOrder([...nodes, node], planFrom, endPoint, planPins);
        if (plan.length !== nodes.length + 1) return;
        const len = routeLength(plan, planFrom, endPoint);
        if (len < bestLen) {
          bestLen = len;
          found = plan;
        }
      });
      if (!found) throw new Error('не удалось упорядочить точки');
      planned = found;
    } else if (nodes.length) {
      planned = planStepOrder(nodes, planFrom, endPoint, planPins);
      if (planned.length !== nodes.length) {
        throw new Error('не удалось упорядочить точки');
      }
    }
    planned.forEach(s => {
      delete s.requiredWhIds;
      if (s.pinned) s.pinPos += shift;
    });
    const steps = [...keptDone, ...planned];

    if (endPoint) {
      steps.push({
        type: 'finish',
        title: `Конечная остановка: ${endPoint.label}`,
        subtitle: 'Завершение маршрута',
        note: '',
        phone: '',
        managerName: '',
        lat: endPoint.lat,
        lng: endPoint.lng,
        done: false
      });
    }

    // Переносим время старта и прибытия только при обновлении своего маршрута за сегодня.
    const today = getToday();
    const continuing = isOwnRoute() && state.activeRouteDate === today;
    const arrivedByKey = new Map(
      (continuing ? state.builtRouteSteps : [])
        .filter(s => !s.done && s.arrivedAt)
        .map(s => [stepPlaceKey(s), s.arrivedAt])
    );
    steps.forEach(s => {
      if (!s.done && arrivedByKey.has(stepPlaceKey(s))) s.arrivedAt = arrivedByKey.get(stepPlaceKey(s));
    });
    // Водитель уже стоит на точке — она остаётся следующей, остальное считается после неё.
    const hereIdx = steps.findIndex(s => !s.done && s.arrivedAt && s.type !== 'finish');
    if (hereIdx > keptDone.length) {
      const [here] = steps.splice(hereIdx, 1);
      steps.splice(keptDone.length, 0, here);
    }
    const previous = {
      builtRouteSteps: state.builtRouteSteps, activeRouteStart: state.activeRouteStart,
      activeRouteDate: state.activeRouteDate, routeOwnerId: state.routeOwnerId,
      lastRouteKey: state.lastRouteKey, routeStartedAt: state.routeStartedAt
    };
    // До первой выполненной точки водитель уже может быть в пути.
    if (!continuing || !state.routeStartedAt) state.routeStartedAt = Date.now();

    state.builtRouteSteps = steps;
    relabelRouteSteps();
    state.activeRouteStart = startPos;
    state.activeRouteDate = today;
    state.routeOwnerId = myId();
    state.lastRouteKey = null;

    try {
      await syncRouteToCloud();
    } catch (err) {
      Object.assign(state, previous);
      throw err;
    }
    await mapRedrawCallback?.(startPos, steps, !auto);
    renderRouteUI();
    haptic('success');

    const warnings = [];
    if (npWarning) warnings.push(npWarning);
    if (missingWhCount) warnings.push(`${missingWhCount} задач(и) ссылаются на удалённый склад — склад не учтён`);
    if (skipped.length) warnings.push(`${skipped.length} задач(и) не попали в маршрут (нет координат или склада)`);
    warnings.push(...checkPinnedDependencies(steps));
    if (warnings.length) alert('⚠️ ' + warnings.join('\n⚠️ '));
    return { ok: true, includedIds: activeTasks.filter(o => taskIncluded(o, steps)).map(o => Number(o.id)) };
  } catch (err) {
    alert('Ошибка построения маршрута: ' + err.message);
    return { ok: false };
  } finally {
    state.routeBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = btnLabel || '🔄 Обновить маршрут';
    }
  }
}

/** Визит и уведомление относятся только к заказам конкретного заезда. */
function orderIdsForStep(st) {
  const active = activeOrderIdSet();
  return stepOrderIds(st).filter(id => active.has(id));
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

// ── Учёт времени: дорога и время на месте ────────────────────────────────────

const ARRIVE_RADIUS_M = 150;            // ближе — считаем, что водитель приехал
const FIRST_POINT_MAX_MS = 4 * 3600000; // первая точка дня: дольше 4 ч от построения — не показываем

/** Ключ места точки — чтобы не потерять отметку приезда при перестроении маршрута. */
function stepPlaceKey(st) {
  return `${st.type}|${Number(st.lat).toFixed(5)}|${Number(st.lng).toFixed(5)}`;
}

/** Индекс точки, к которой водитель едет сейчас. */
function currentStepIdx() {
  return state.builtRouteSteps.findIndex(s => !s.done && s.type !== 'finish');
}

function fmtDuration(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

/**
 * Время по выполненной точке: от выполнения предыдущей точки (или построения маршрута)
 * до выполнения этой. Если был отмечен приезд — делим на дорогу и время на месте.
 */
export function stepTiming(idx) {
  const steps = state.builtRouteSteps;
  const st = steps[idx];
  if (!st?.doneAt) return null;
  const prevTimes = steps
    .filter(s => s !== st && s.doneAt && s.doneAt <= st.doneAt)
    .map(s => s.doneAt);
  const isFirst = prevTimes.length === 0;
  const from = isFirst ? state.routeStartedAt : Math.max(...prevTimes);
  if (!from || st.doneAt < from) return null;
  if (isFirst && st.doneAt - from > FIRST_POINT_MAX_MS) return null;

  const total = st.doneAt - from;
  const arrived = st.arrivedAt && st.arrivedAt >= from && st.arrivedAt <= st.doneAt ? st.arrivedAt : null;
  return {
    isFirst,
    total,
    drive: arrived ? arrived - from : null,
    onsite: arrived ? st.doneAt - arrived : null
  };
}

export function stepTimingText(idx) {
  const t = stepTiming(idx);
  if (!t) return '';
  if (t.drive !== null) return `🚗 в дороге ${fmtDuration(t.drive)} · 📦 на месте ${fmtDuration(t.onsite)}`;
  return `⏱ ${fmtDuration(t.total)} ${t.isFirst ? 'с начала маршрута' : 'с прошлой точки'}`;
}

// ── История: запись визита в point_visits ────────────────────────────────────

function visitKind(st) {
  if (st.type === 'warehouse') return 'warehouse';
  if (st.type === 'np_drop') return 'np';
  return 'client';
}

/** Пишет визит выполненной точки. Ошибка не мешает работе — история просто не пополнится. */
async function recordVisit(idx) {
  const st = state.builtRouteSteps[idx];
  if (!st || st.type === 'finish' || !st.doneAt) return;
  const t = stepTiming(idx);
  const whId = st.type === 'warehouse' ? st.warehouseId : (st.type === 'np_drop' ? st.npBranchId : null);
  const wh = whId != null ? state.warehouses.find(w => Number(w.id) === Number(whId)) : null;
  const firstOrder = st.type === 'client'
    ? state.orders.find(o => Number(o.id) === Number(st.orderId))
    : null;
  const arrived = t && t.drive !== null ? st.arrivedAt : null;
  const row = {
    visit_date: getToday(),
    driver_id: myId(),
    kind: visitKind(st),
    warehouse_id: whId != null ? Number(whId) : null,
    warehouse_name: wh?.name || (whId != null ? st.title : null),
    order_ids: orderIdsForStep(st),
    client_phone: st.type === 'client' ? (normalizeUaPhone(st.phone) || null) : null,
    address: st.type === 'client' ? (st.rawAddress || firstOrder?.address || null) : null,
    arrived_at: arrived ? new Date(arrived).toISOString() : null,
    done_at: new Date(st.doneAt).toISOString(),
    drive_min: t && t.drive !== null ? Math.round(t.drive / 60000) : null,
    onsite_min: t && t.onsite !== null ? Math.round(t.onsite / 60000) : null,
    total_min: t ? Math.round(t.total / 60000) : null,
    arrival_source: arrived ? (st.arrivalSource || null) : null
  };
  try {
    const res = await sbRest('point_visits', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([row])
    });
    if (res && res[0]?.id) st.visitId = res[0].id;
  } catch (e) {
    console.warn('История: визит не записан', e);
  }
}

/**
 * Задачу отметили в списке, а в маршруте её нет — пишем визит без времени приезда.
 * Сняли отметку — убираем сегодняшний визит этой задачи.
 */
export async function recordOrderVisitOutsideRoute(order, delivered) {
  if (!order || !canManageRoute()) return;
  const id = Number(order.id);
  try {
    if (!delivered) {
      await sbRest(`point_visits?visit_date=eq.${getToday()}&arrived_at=is.null&order_ids=cs.{${id}}`, { method: 'DELETE' });
      return;
    }
    const pickup = isPickupOnlyTask(order);
    const whId = pickup ? Number((order.warehouse_ids || [])[0]) || null : null;
    const wh = whId ? state.warehouses.find(w => Number(w.id) === whId) : null;
    await sbRest('point_visits', {
      method: 'POST',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify([{
        visit_date: getToday(),
        driver_id: myId(),
        kind: pickup ? 'warehouse' : 'client',
        warehouse_id: whId,
        warehouse_name: wh?.name || null,
        order_ids: [id],
        client_phone: pickup ? null : (normalizeUaPhone(order.client_phone) || null),
        address: pickup ? null : (order.address || null),
        done_at: new Date().toISOString()
      }])
    });
  } catch (e) {
    console.warn('История: визит не записан', e);
  }
}

/** Отметку сняли — убираем визит из истории, чтобы не было ложных записей. */
async function removeVisit(st) {
  if (!st?.visitId) return;
  try {
    await sbRest(`point_visits?id=eq.${Number(st.visitId)}`, { method: 'DELETE' });
  } catch (e) {
    console.warn('История: визит не удалён', e);
  }
  delete st.visitId;
}

function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

/** Отмечает приезд на текущую точку (кнопка «📍 На месте» или автоматически по GPS). */
async function setArrived(idx, auto) {
  const st = state.builtRouteSteps[idx];
  if (!st || st.done || st.arrivedAt) return;
  st.arrivedAt = Date.now();
  st.arrivalSource = auto ? 'gps' : 'button';
  haptic(auto ? 'light' : 'select');
  showToast(auto ? `📍 Вы на месте — приезд отмечен в ${timeLabel(st.arrivedAt)}` : '📍 Приезд отмечен');
  try {
    await commitRouteChange();
  } catch (e) {
    console.warn('Не удалось сохранить приезд:', e);
  }
}

export async function markArrived(idx) {
  if (!isOwnRoute() || !canManageRoute()) return;
  if (idx !== currentStepIdx()) return;
  await setArrived(idx, false);
}

/** Вызывается при каждой новой позиции водителя: рядом со следующей точкой — отмечаем приезд. */
export async function checkArrival(lat, lng) {
  if (!isOwnRoute() || !canManageRoute() || state.routeBusy) return;
  if (!isValidLatLng(lat, lng)) return;
  const idx = currentStepIdx();
  const st = state.builtRouteSteps[idx];
  if (!st || st.arrivedAt || !isValidLatLng(st.lat, st.lng)) return;
  if (haversineDist(lat, lng, st.lat, st.lng) * 1000 > ARRIVE_RADIUS_M) return;
  await setArrived(idx, true);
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
    timing_text: stepTimingText(idx) || null,
    next
  });
}

// Обе кнопки меняют один маршрут. Блокировка действует до конца записи,
// а повторный тап на том же месте отсеиваем и после быстрой перерисовки.
function setCompletionBusy(busy) {
  state.routeBusy = busy;
  document.querySelectorAll('[data-act="toggleStep"], [data-act="toggleOrder"]')
    .forEach(button => { button.disabled = busy; });
}

export function beginCompletion(event) {
  if (state.routeBusy) {
    showToast('Дождись сохранения маршрута');
    return false;
  }
  if (event?.detail > 0) {
    const { timeStamp, clientX, clientY } = event;
    const last = state.lastCompletionTap;
    if (last && timeStamp >= last.timeStamp && timeStamp - last.timeStamp < 350 &&
        Math.hypot(clientX - last.clientX, clientY - last.clientY) < 24) return false;
    state.lastCompletionTap = { timeStamp, clientX, clientY };
  }
  setCompletionBusy(true);
  return true;
}

export function endCompletion() {
  setCompletionBusy(false);
}

export async function toggleStepDone(idx, event) {
  const st = state.builtRouteSteps[idx];
  if (!st || !isOwnRoute() || !canManageRoute()) return;

  const next = !st.done;
  if (!beginCompletion(event)) return;
  try {
    const active = activeOrderIdSet();
    if (!state.ordersLoaded && stepOrderIds(st).length) throw new Error('Дождись загрузки задач.');
    if (next && st.type === 'np_drop') {
      const pending = state.orders.some(o => active.has(Number(o.id)) && stepOrderIds(st).includes(Number(o.id)) &&
        (o.warehouse_ids || []).some(wh => !visitedFor(state.builtRouteSteps, o.id, wh)));
      if (pending) throw new Error('Сначала отметь забор всех посылок на складах.');
    }
    const closeIds = stepCloseIds(st).filter(id => {
      if (!active.has(id)) return false;
      if (st.type !== 'warehouse') return true;
      const order = state.orders.find(o => Number(o.id) === id);
      if (!next) return order.status === 'delivered';
      return order.status !== 'delivered' && order.warehouse_ids.every(wh =>
        Number(wh) === Number(st.warehouseId) || visitedFor(state.builtRouteSteps, id, wh));
    });
    if (closeIds.length) {
      const patch = {
        status: next ? 'delivered' : 'new',
        delivered_at: next ? new Date().toISOString() : null
      };
      // Фильтр в БД защищает и от переноса с другого устройства до обновления списка.
      const filter = `archived_at=is.null&or=(postponed_until.is.null,postponed_until.lte.${getToday()})`;
      const updated = await sbRest(`orders?id=in.(${closeIds.join(',')})&${filter}&select=id`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patch)
      });
      const saved = new Set((updated || []).map(o => Number(o.id)));
      state.orders.filter(o => saved.has(Number(o.id))).forEach(o => Object.assign(o, patch));
      if (closeIds.some(id => !saved.has(id))) throw new Error('Состав задач изменился. Обнови маршрут.');
      ordersChangedCallback?.(); // список задач сразу показывает новую отметку
    }
    st.done = next;
    if (next) {
      st.doneAt = Date.now();
      if (st.type !== 'finish') await recordVisit(idx); // id визита сохраняется в маршруте
    } else {
      await removeVisit(st);
      delete st.doneAt;
      delete st.arrivedAt;
    }
    await syncRouteToCloud();
    haptic('light');
    if (next && st.type !== 'finish') notifyPointDone(idx).catch(e => console.warn('notify:', e));
    if (next && st.type === 'warehouse' && typeof window.cargoPickup === 'function') window.cargoPickup(st);
    if (next) window.onDriverActionLocation?.('шаг выполнен', { lat: st.lat, lng: st.lng });
    if (next) sendReportIfRouteDone().catch(e => console.warn('Итоги маршрута:', e));
  } catch (err) {
    alert('Не удалось сохранить отметку: ' + err.message);
  } finally {
    endCompletion();
  }
  renderRouteUI();
  if (state.activeRouteStart) mapRedrawCallback?.(state.activeRouteStart, state.builtRouteSteps, false);
}

/**
 * Задачу отметили (или вернули) в списке задач — синхронизируем отметку точки маршрута,
 * чтобы список и маршрут не расходились.
 */
export async function syncStepsWithOrder(orderId, delivered) {
  if (!isOwnRoute()) return false;
  const id = Number(orderId);
  let changed = false;
  let inRoute = false;
  const steps = state.builtRouteSteps;
  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    const ids = stepCloseIds(st);
    if (!ids.includes(id)) continue;
    inRoute = true;
    // Шаг с несколькими задачами выполнен, только когда закрыты все.
    const allDone = (st.type !== 'warehouse' || ids.length === stepOrderIds(st).length) &&
      ids.every(x => state.orders.find(o => Number(o.id) === x)?.status === 'delivered');
    const next = delivered ? allDone : false;
    if (Boolean(st.done) === next) continue;
    st.done = next;
    if (next) {
      st.doneAt = Date.now();
      await recordVisit(idx);
    } else {
      await removeVisit(st);
      delete st.doneAt;
      delete st.arrivedAt;
    }
    changed = true;
  }
  if (changed) {
    await commitRouteChange();
    if (delivered) sendReportIfRouteDone().catch(e => console.warn('Итоги маршрута:', e));
  }
  return inRoute;
}

/**
 * Итоги маршрута админу: когда закрыта последняя точка (или водитель завершил маршрут сам).
 * Повторы отсекает сервер — он помнит, сколько точек было в прошлом отчёте.
 */
async function sendReportIfRouteDone({ manual = false } = {}) {
  if (!isOwnRoute()) return;
  const points = state.builtRouteSteps.filter(s => s.type !== 'finish');
  if (!points.some(s => s.done)) return;
  if (!manual && points.some(s => !s.done)) return;
  const res = await sendRouteReport();
  if (res.ok && res.sent) showToast('🏁 Маршрут завершён · итоги отправлены админу', 3000);
  else if (!res.ok) console.warn('Итоги маршрута не отправлены:', res.error);
}

/** Завершает свой маршрут: убирает его в базе и на экране. Задачи остаются в списке. */
export async function finishMyRoute() {
  if (!isOwnRoute()) return;
  if (!confirm('Завершить маршрут? Маршрут уберётся у всех. Задачи останутся в списке.')) return;

  const me = myId();
  // Итоги — пока маршрут (время старта, километраж) ещё лежит в базе
  await sendReportIfRouteDone({ manual: true }).catch(e => console.warn('Итоги маршрута:', e));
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

// ---------- Доставка не состоялась ----------

/**
 * Перестраивает свой маршрут после отметки «не получилось».
 * no_answer — точка уходит в конец (заедем позже), перенос и отказ — точка убирается.
 */
export async function applyProblemToRoute(orderIds, reason) {
  if (!isOwnRoute()) return;
  const ids = new Set(orderIds.map(Number));
  const steps = state.builtRouteSteps;
  if (reason === 'no_answer') {
    const idx = steps.findIndex(st => !st.done && st.type === 'client' && stepCloseIds(st).some(id => ids.has(id)));
    if (idx < 0) return;
    const [st] = steps.splice(idx, 1);
    delete st.arrivedAt;
    delete st.arrivalSource;
    st.pinned = false;
    delete st.pinPos;
    const finishIdx = steps.findIndex(s => s.type === 'finish');
    steps.splice(finishIdx >= 0 ? finishIdx : steps.length, 0, st);
  } else {
    pruneRouteToOrders();
  }
  relabelRouteSteps();
  await commitRouteChange();
  // Отказ или перенос последней точки — маршрут тоже закончен
  if (reason !== 'no_answer') sendReportIfRouteDone().catch(e => console.warn('Итоги маршрута:', e));
}

// ---------- Примерное время прибытия ----------

let routeFc = []; // прогноз по точкам показанного маршрута, пересчитывается при каждой отрисовке списка

function refreshAfterDwell() {
  renderRouteStepsList();
  ordersChangedCallback?.();
}

/** Прогноз для точки показанного маршрута (для попапа на карте). */
export function forecastForStep(st) {
  const idx = state.builtRouteSteps.indexOf(st);
  if (idx < 0) return null;
  return forecastRoute(state.builtRouteSteps, state.activeRouteStart)[idx];
}

/**
 * Прогноз по задачам: id задачи → { etaMs, minutesLeft, onSite }.
 * Берём сегодняшние маршруты всех водителей; свой маршрут — из памяти (он свежее).
 */
export function orderEtaMap() {
  ensureDwellStats(refreshAfterDwell);
  const map = new Map();
  const add = (steps, start) => {
    const fc = forecastRoute(steps, start);
    steps.forEach((st, i) => {
      if (!fc[i]) return;
      stepCloseIds(st).forEach(id => {
        if (!map.has(id) || (st.type === 'warehouse' && !st.done)) map.set(id, fc[i]);
      });
    });
  };
  if (state.builtRouteSteps.length && state.activeRouteDate === getToday()) {
    add(state.builtRouteSteps, state.activeRouteStart);
  }
  state.driverLocations.forEach(d => {
    if (state.builtRouteSteps.length && Number(d.driver_id) === Number(state.routeOwnerId)) return;
    const steps = liveRouteSteps(d);
    if (steps.length) add(steps, d.route_data.start);
  });
  return map;
}

function etaHtml(idx, big = false) {
  const f = routeFc[idx];
  if (!f) return '';
  if (f.onSite) return '';
  return `<div class="step-eta${big ? ' big' : ''}">${esc(etaText(f))}</div>`;
}

// ---------- Список точек маршрута ----------

function stepNumClass(st) {
  if (st.done) return 'step-done-mark';
  if (st.type === 'finish') return 'step-finish';
  if (st.type === 'np_drop' || (st.type === 'warehouse' && st.isNp)) return 'step-np';
  if (st.type === 'warehouse') return 'step-wh';
  return 'step-client';
}

function stepIcon(st) {
  if (st.type === 'finish') return '🏁';
  if (st.type === 'np_drop') return '📮';
  if (st.type === 'warehouse') return st.isNp ? '📮' : '🏭';
  return '🏠';
}

/** Короткий заголовок: номер точки уже виден в кружке, поэтому для клиента показываем просто адрес. */
function stepDisplayTitle(st) {
  if (st.type === 'client' && st.rawAddress) return st.rawAddress;
  return st.title || '';
}

function stepInfoHtml(st) {
  // Имя берём из задачи: его могли дописать после построения маршрута.
  const order = st.type === 'client' ? state.orders.find(o => Number(o.id) === Number(st.orderId)) : null;
  const clientName = order?.client_name || st.clientName || '';
  return `
    ${clientName ? `<div class="step-mgr">👤 ${esc(clientName)}</div>` : ''}
    ${st.managerName ? `<div class="step-mgr">💼 ${esc(st.managerName)}</div>` : ''}
    ${st.subtitle ? `<div class="step-sub">${esc(st.subtitle)}</div>` : ''}
    ${st.note ? `<div class="code-note">🔑 ${esc(st.note)}</div>` : ''}
    ${st.pinned && !st.done ? '<div class="step-sub" style="color:var(--amber); font-weight:600;">📌 Место закреплено вручную</div>' : ''}`;
}

/** Кнопки связи: чат, номер, реквизиты (для клиента). */
function contactButtons(st) {
  const phone = normalizeUaPhone(st.phone);
  const isClient = st.type === 'client';
  return [
    phone ? `<button type="button" class="act-btn blue" data-act="openChat" data-phone="${esc(phone)}" title="Чат в Telegram" aria-label="Чат">✈️</button>` : '',
    phone ? `<button type="button" class="act-btn" data-act="copy" data-text="${esc(phone)}" title="Скопировать номер" aria-label="Скопировать номер">📞</button>` : '',
    isClient ? `<button type="button" class="act-btn" data-act="openReq" data-phone="${esc(phone)}" title="Отправить реквизиты" aria-label="Реквизиты">💳</button>` : ''
  ].join('');
}

/** Кнопки ⬆️⬇️: двигать можно только невыполненные точки и не выше выполненных. */
function moveButtons(idx, size = '') {
  const steps = state.builtRouteSteps;
  const st = steps[idx];
  if (!isOwnRoute() || st.done || st.type === 'finish') return '';
  const upOff = idx === 0 || steps[idx - 1]?.done;
  const downOff = idx === steps.length - 1 || steps[idx + 1]?.type === 'finish' || steps[idx + 1]?.done;
  return `
    <button type="button" class="act-btn ${size}" onclick="window.moveRouteStep(${idx}, -1)" ${upOff ? 'disabled' : ''} aria-label="Выше">↑</button>
    <button type="button" class="act-btn ${size}" onclick="window.moveRouteStep(${idx}, 1)" ${downOff ? 'disabled' : ''} aria-label="Ниже">↓</button>`;
}

/** Большая карточка следующей точки: главное действие водителя. */
function nextStepHtml(idx) {
  const st = state.builtRouteSteps[idx];
  const own = isOwnRoute();
  const extra = contactButtons(st) + moveButtons(idx);
  let arrival = '';
  if (st.type !== 'finish') {
    if (st.arrivedAt) {
      arrival = `<div class="arrival-note">📍 На месте с ${esc(timeLabel(st.arrivedAt))}</div>`;
    } else if (own) {
      arrival = `<button type="button" class="btn btn-outline arrival-btn" data-act="markArrived" data-idx="${idx}">📍 Я на месте</button>`;
    }
  }
  return `
    <div class="next-label">Следующая точка</div>
    <div class="card next-card">
      <div class="task-top">
        <div class="step-num ${stepNumClass(st)}">${st.type === 'finish' ? '🏁' : idx + 1}</div>
        <div class="step-body">
          <div class="step-title">${stepIcon(st)} ${esc(stepDisplayTitle(st))}</div>
          ${etaHtml(idx, true)}
          ${stepInfoHtml(st)}
        </div>
      </div>
      <div class="next-actions">
        <button type="button" class="btn btn-primary" data-act="openNav" data-lat="${esc(st.lat)}" data-lng="${esc(st.lng)}">🧭 Навигатор</button>
        ${own ? `<button type="button" class="btn btn-success" data-act="toggleStep" data-idx="${idx}">✅ Готово</button>` : ''}
      </div>
      ${arrival}
      ${(own && st.type === 'client' && stepCloseIds(st).length)
        ? `<button type="button" class="btn btn-outline problem-btn" data-act="openProblem" data-ids="${esc(stepCloseIds(st).join(','))}">⚠️ Не получилось доставить</button>`
        : ''}
      ${extra.trim() ? `<div class="act-row" style="margin-top:10px;">${extra}</div>` : ''}
    </div>`;
}

/** Компактная строка точки (впереди или уже выполненная). */
function compactStepHtml(idx) {
  const st = state.builtRouteSteps[idx];
  const own = isOwnRoute();
  const isFinish = st.type === 'finish';
  // Связь с клиентом — на карточке следующей точки; здесь только перестановка, чтобы не было каши из кнопок.
  const extra = st.done ? '' : moveButtons(idx, 'sm');
  const toggle = (own && !isFinish)
    ? `<button type="button" class="act-btn ${st.done ? '' : 'green'}" data-act="toggleStep" data-idx="${idx}" aria-label="${st.done ? 'Вернуть' : 'Выполнено'}">${st.done ? '↩️' : '✓'}</button>`
    : '';
  const nav = st.done
    ? ''
    : `<button type="button" class="act-btn blue" data-act="openNav" data-lat="${esc(st.lat)}" data-lng="${esc(st.lng)}" aria-label="Навигатор">🧭</button>`;
  return `
    <div class="route-step ${st.done ? 'done' : ''}">
      <div class="step-num ${stepNumClass(st)}">${st.done ? '✓' : (isFinish ? '🏁' : idx + 1)}</div>
      <div class="step-body">
        <div class="step-title">${stepIcon(st)} ${esc(stepDisplayTitle(st))}</div>
        ${st.done
          ? `${st.doneAt ? `<div class="step-sub step-timing">✓ в ${esc(clockLabel(st.doneAt))}${stepTimingText(idx) ? ' · ' + esc(stepTimingText(idx)) : ''}</div>` : ''}`
          : etaHtml(idx) + stepInfoHtml(st)}
        ${extra.trim() ? `<div class="step-actions">${extra}</div>` : ''}
      </div>
      <div class="step-side">${nav}${toggle}</div>
    </div>`;
}

export function renderRouteStepsList() {
  const container = document.getElementById('route-steps-list');
  const footer = document.getElementById('gmaps-links-container');
  if (!container) return;

  const own = isOwnRoute();
  const steps = state.builtRouteSteps;
  let html = '';
  ensureDwellStats(refreshAfterDwell);
  routeFc = forecastRoute(steps, state.activeRouteStart);

  if (!own) {
    const owner = state.driverLocations.find(d => Number(d.driver_id) === Number(state.routeOwnerId));
    html += `<div class="notice gray"><span class="notice-text">👀 Маршрут водителя ${esc(owner?.driver_name || '')} — только просмотр</span></div>`;
  }

  const doneIdx = [];
  const todoIdx = [];
  steps.forEach((st, idx) => (st.done ? doneIdx : todoIdx).push(idx));

  if (doneIdx.length) {
    html += `
      <details class="done-group">
        <summary>✓ Выполнено · ${doneIdx.length}</summary>
        ${doneIdx.map(compactStepHtml).join('')}
      </details>`;
  }

  const nextIdx = todoIdx.find(i => steps[i].type !== 'finish') ?? todoIdx[0];
  if (nextIdx === undefined) {
    html += '<div class="notice"><span class="notice-text">🎉 Все точки выполнены!</span></div>';
  } else {
    html += nextStepHtml(nextIdx);
  }

  const restIdx = todoIdx.filter(i => i !== nextIdx);
  if (restIdx.length) {
    html += `<div class="section-head"><span class="section-title">Дальше · ${restIdx.length}</span></div>`;
    html += restIdx.map(compactStepHtml).join('');
  }

  container.innerHTML = html;

  if (!footer) return;
  // Ссылки на Google Maps — только по оставшимся точкам (не ведём через уже выполненные).
  const remaining = steps.filter(s => !s.done && isValidLatLng(s.lat, s.lng));
  const chunks = [];
  for (let i = 0; i < remaining.length; i += 9) chunks.push(remaining.slice(i, i + 9));

  const links = chunks.map((chunk, cIdx) => {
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
      ? `🗺️ Google Maps — часть ${cIdx + 1} из ${chunks.length}`
      : '🗺️ Весь оставшийся путь в Google Maps';
    return `<button type="button" class="btn btn-secondary" data-act="openUrl" data-url="${esc(url)}">${esc(label)}</button>`;
  });

  const tools = [];
  if (own && steps.some(s => s.pinned && !s.done)) {
    tools.push('<button type="button" class="btn btn-ghost" onclick="window.resetRoutePins()">↺ Сбросить ручной порядок</button>');
  }
  if (own) {
    tools.push('<button type="button" class="btn btn-ghost" onclick="window.finishMyRoute()">🏁 Завершить маршрут</button>');
  }
  footer.innerHTML = links.join('') + tools.join('');
}
