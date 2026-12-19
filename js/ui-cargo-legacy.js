import { state, sbRest, canManageRoute, getToday, isPickupOnlyTask, isPostponed } from './state.js';
import { esc } from './utils.js';

// Один заказ может занимать несколько складских точек, а одна точка — несколько заказов.
// Берём только отметки водителя за текущую дату. История остаётся после завершения маршрута.
export function cargoLoads(visits, driverId, day) {
  const loads = new Map();
  function add(orderIds, warehouseId, name) {
    const wh = Number(warehouseId);
    if (!Number.isSafeInteger(wh) || wh <= 0 || !Array.isArray(orderIds)) return;
    for (const id of orderIds.map(Number)) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!loads.has(id)) loads.set(id, new Map());
      loads.get(id).set(wh, name || loads.get(id).get(wh));
    }
  }
  for (const v of visits) {
    if (v.kind === 'warehouse' && v.visit_date === day && Number(v.driver_id) === driverId) {
      add(v.order_ids, v.warehouse_id, v.warehouse_name);
    }
  }
  // Если запись визита не удалась, используем также выполненные точки своего маршрута.
  if (state.activeRouteDate === day && Number(state.routeOwnerId) === driverId) {
    for (const s of state.builtRouteSteps) {
      if (s.done && s.type === 'warehouse') add(s.orderIds || [s.orderId], s.warehouseId);
    }
  }
  return loads;
}

export function cargoRows(loads, orders) {
  const byId = new Map(orders.map(o => [Number(o.id), o]));
  const names = new Map(state.warehouses.map(w => [Number(w.id), w.name]));
  const rows = [];
  for (const [id, loaded] of loads) {
    const o = byId.get(id);
    const pickup = isPickupOnlyTask(o);
    const tomorrow = pickup && !o.np_send;
    // «Забор на завтра» выполнен при загрузке. Другие задачи закрываются при выдаче.
    if (o?.status === 'delivered' && !tomorrow) continue;
    const required = [...new Set((o?.warehouse_ids || []).map(Number))];
    const missing = required.filter(wh => !loaded.has(wh));
    const warehouses = [...loaded].map(([wh, name]) => ({
      id: wh, name: names.get(wh) || name || 'Склад №' + wh
    }));
    let check = '';
    if (!o) check = 'Задача недоступна';
    else if (o.status === 'cancelled' || o.problem === 'refused') check = 'Отказ клиента';
    else if (o.archived_at) check = 'Задача в архиве';
    else if (isPostponed(o)) check = 'Доставка перенесена';
    else if (warehouses.some(w => !required.includes(w.id))) check = 'Изменились склады';
    rows.push({
      id, warehouses, check, note: o?.note || '',
      type: !o ? 'Без данных' : tomorrow ? 'На завтра' : pickup ? 'Новая почта' : 'Доставка',
      destination: pickup ? '' : [o?.client_name, o?.address].filter(Boolean).join(' · '),
      missing: missing.map(wh => names.get(wh) || 'Склад №' + wh)
    });
  }
  return rows;
}

function orderHtml(row, showWarehouses) {
  const { id, type, destination, note, check, warehouses, missing } = row;
  return `<article class="cargo-order">
    <div class="cargo-line"><strong>Заказ №${id}</strong><span class="tag tag-blue">${esc(type)}</span></div>
    ${destination ? `<div class="cargo-destination">${esc(destination)}</div>` : ''}
    ${note ? `<div class="cargo-note">${esc(note)}</div>` : ''}
    ${showWarehouses ? `<div class="cargo-source">Забрано · ${esc(warehouses.map(w => w.name).join(', '))}</div>` : ''}
    ${missing.length && !check ? `<div class="cargo-warning">Осталось забрать · ${esc(missing.join(', '))}</div>` : ''}
    ${check ? `<div class="cargo-warning">${esc(check)} · проверь груз</div>` : ''}
  </article>`;
}

export function cargoHtml(rows, byWarehouse) {
  const onboard = rows.filter(r => !r.check);
  const review = rows.filter(r => r.check);
  const groups = new Map();
  for (const row of onboard) {
    for (const w of row.warehouses) {
      if (!groups.has(w.id)) groups.set(w.id, { name: w.name, orders: [] });
      groups.get(w.id).orders.push(row);
    }
  }
  const counts = [
    [onboard.length, 'Заказов'], [groups.size, 'Складов'], [review.length, 'Проверить']
  ];
  const summary = `<div class="card cargo-counts">${counts.map(([n, label]) =>
    `<div><strong>${n}</strong>${label}</div>`).join('')}</div>`;
  const cards = list => list.map(r => `<div class="card">${orderHtml(r, true)}</div>`).join('');
  const warning = review.length ? `<h2 class="cargo-heading">Проверить · ${review.length}</h2>${cards(review)}` : '';
  const content = byWarehouse
    ? [...groups.values()].map(g => `<section class="card"><h3 class="cargo-line">${esc(g.name)}
        <span class="tag">${g.orders.length}</span></h3>${g.orders.map(r => orderHtml(r, false)).join('')}</section>`).join('')
    : cards(onboard);
  return summary + warning + (onboard.length
    ? `<h2 class="cargo-heading">В машине · ${onboard.length}</h2>${content}`
    : '<div class="card empty-state">Нет подтверждённых заказов в машине</div>');
}

async function readCargo(driverId, day) {
  const visits = [];
  const query = 'point_visits?select=driver_id,visit_date,kind,order_ids,warehouse_id,warehouse_name' +
    `&driver_id=eq.${driverId}&visit_date=eq.${day}&kind=eq.warehouse&order=id.asc`;
  for (let offset = 0; ; offset += 100) {
    const page = await sbRest(query + '&limit=100&offset=' + offset);
    visits.push(...page);
    if (page.length < 100) break;
  }
  const loads = cargoLoads(visits, driverId, day);
  const ids = [...loads.keys()];
  const orders = [];
  // Читаем также архивные заказы: после отказа груз может остаться в машине.
  for (let i = 0; i < ids.length; i += 50) {
    const fields = 'id,status,archived_at,problem,postponed_until,warehouse_ids,client_name,address,note,np_send';
    orders.push(...await sbRest(`orders?select=${fields}&id=in.(${ids.slice(i, i + 50).join(',')})`));
  }
  return cargoRows(loads, orders);
}

let byWarehouse = false;
let request = 0;
let snapshot = null;

function renderCargo() {
  const list = document.getElementById('legacy-list');
  if (!list || !snapshot) return;
  if (!canManageRoute() || snapshot.driverId !== Number(state.currentUser?.telegram_id) || snapshot.day !== getToday()) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = cargoHtml(snapshot.rows, byWarehouse);
}

export function setCargoView(view) {
  byWarehouse = view === 'warehouse';
  document.querySelectorAll('[data-act="cargoView"]').forEach(b =>
    b.setAttribute('aria-pressed', String((b.dataset.view === 'warehouse') === byWarehouse)));
  renderCargo();
}

export async function refreshCargo() {
  const screen = document.getElementById('screen-cargo');
  const driverId = Number(state.currentUser?.telegram_id);
  if (!screen?.classList.contains('active')) return;
  if (!canManageRoute() || !driverId) {
    ++request;
    snapshot = null;
    document.getElementById('legacy-list').innerHTML = '';
    document.getElementById('legacy-status').textContent = '';
    return;
  }
  const day = getToday();
  const seq = ++request;
  const status = document.getElementById('legacy-status');
  const list = document.getElementById('legacy-list');
  if (snapshot?.driverId !== driverId || snapshot.day !== day) {
    list.innerHTML = '';
    snapshot = null;
  }
  status.textContent = 'Обновляю…';
  try {
    const rows = await readCargo(driverId, day);
    if (seq !== request || Number(state.currentUser?.telegram_id) !== driverId || !canManageRoute()) return;
    if (day !== getToday()) return refreshCargo();
    const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    snapshot = { driverId, day, rows, time };
    renderCargo();
    status.textContent = 'Обновлено в ' + time;
  } catch (err) {
    if (seq !== request) return;
    console.warn('Не удалось обновить груз', err);
    status.textContent = snapshot ? 'Нет обновления. Данные за ' + snapshot.time : 'Не удалось загрузить груз. Повтори попытку.';
  }
}
