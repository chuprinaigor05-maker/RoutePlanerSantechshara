// Node >=22.15. Run: node --test tests/route.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const state = {};
const alerts = [], toasts = [], writes = [], visits = [], visitDeletes = [];
let failSave, remotePostponed;
const fields = {};
globalThis.document = { getElementById: id => fields[id] };
globalThis.window = {};
globalThis.alert = msg => alerts.push(msg);
globalThis.fetch = async () => ({ ok: true, json: async () => ({ routes: [{ duration: '60s' }] }) });

async function sbRest(path, options = {}) {
  const body = options.body && JSON.parse(options.body);
  if (path.startsWith('orders?id=eq.')) return null;
  if (path === 'orders') return [{ ...body[0], id: 99 }];
  if (path.startsWith('orders?id=in.')) {
    const ids = path.match(/in\.\(([^)]+)\)/)[1].split(',').map(Number);
    const saved = ids.filter(id => id !== remotePostponed || !path.includes('postponed_until.lte.'));
    writes.push({ ids: saved, status: body.status });
    return saved.map(id => ({ id }));
  }
  if (path === 'point_visits') return [{ id: visits.push(body[0]) }];
  if (path.startsWith('point_visits?') && options.method === 'DELETE') {
    visitDeletes.push(path);
    return null;
  }
  if (path.startsWith('driver_locations?')) {
    if (failSave === 'error') throw Error('offline');
    return failSave === 'empty' ? [] : [{ driver_id: 1 }];
  }
  throw Error('Unexpected request: ' + path);
}

// Only external dependencies are mocked. Run the real route, order form and distance logic.
globalThis.fixture = { state, sbRest, showToast: msg => toasts.push(msg) };
const mocks = {
  './config.js': 'export const CONFIG = { DEFAULT_START: { lat: 50, lng: 30 } };',
  './state.js': `
    export const { state, sbRest, showToast } = globalThis.fixture;
    export const getToday = () => '2026-12-19', canManageRoute = () => true,
      isPostponed = o => o.postponed_until > getToday(),
      isPickupOnlyTask = o => o.address.startsWith('📦 Забор со склада'),
      haptic = () => {}, getManagerDisplayName = () => '', copyToClipboard = () => {}, openTelegramChat = () => {};
  `,
  './notify.js': 'export const notify = async () => ({ok:true}), sendRouteReport = notify;',
  './eta.js': 'export const forecastRoute = () => [], ensureDwellStats = () => {}, etaText = () => "", clockLabel = etaText;',
  './ui-history.js': 'export const clearOrderPhoneHistory = () => {};'
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(mocks, specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
    }
    return next(specifier, context);
  }
});
const route = await import('../js/route.js');
const { addOrder, openEditOrder, saveEditOrder, toggleOrderDelivered } = await import('../js/ui-orders.js');
hooks.deregister();

function pickup(id, warehouse_ids = [1], np_send = false) {
  return { id, warehouse_ids, np_send, status: 'new', address: '📦 Забор со склада', note: 'box-' + id };
}
const client = id => ({ ...pickup(id), address: 'Client ' + id, lat: 50.3, lng: 30 });
const steps = () => state.builtRouteSteps;
const build = () => route.buildOptimalRoute({ auto: true });
const toggle = i => route.toggleStepDone(i);

beforeEach(() => {
  alerts.length = toasts.length = writes.length = visits.length = visitDeletes.length = 0;
  failSave = remotePostponed = null;
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, {
    orders: [], ordersLoaded: true, currentUser: { telegram_id: 1 }, builtRouteSteps: [],
    driverLocations: [{ driver_id: 1 }], selectedWhForOrder: new Set(), currentTaskMode: 'pickup',
    warehouses: [1, 2, 3].map(id => ({ id, lat: 50 + id / 10, lng: 30, name: 'W' + id, is_np: id === 3 }))
  });
  for (const name of ['note', 'address', 'lat', 'lng', 'phone', 'coords-status', 'np-send']) {
    fields['ord-' + name] = { value: '' };
  }
  fields['add-order-submit-btn'] = {};
});

test('a new delivery needs a second visit, without changing the first manifest', async () => {
  state.orders.push(client(1));
  await build();
  await toggle(0);
  state.orders.push(client(2));
  await build();
  const wh = steps().filter(s => s.type === 'warehouse');
  assert.deepEqual(wh.map(s => s.orderIds), [[1], [2]]);
  assert.ok(steps().indexOf(wh[1]) < steps().findIndex(s => s.orderId === 2));
  assert.doesNotMatch(wh[0].subtitle, /Client 2/);
  await toggle(steps().indexOf(wh[1]));
  assert.deepEqual(visits.map(v => v.order_ids), [[1], [2]]);
  assert.deepEqual(writes, []);
});

test('multi-warehouse pickup survives reload, rebuild and undo in reverse order', async () => {
  state.orders.push(pickup(1, [1, 2]));
  await build();
  await toggle(1);
  assert.deepEqual(writes, []);
  state.builtRouteSteps = [];
  route.hydrateSharedRouteFromDrivers();
  await build();
  assert.deepEqual(steps().map(s => s.done), [true, false]);
  await toggle(1);
  assert.equal(state.orders[0].status, 'delivered');
  await toggle(0);
  assert.equal(state.orders[0].status, 'new');
  await toggle(0);
  assert.deepEqual(writes.map(w => w.status), ['delivered', 'new', 'delivered']);
});

test('mixed stop closes ordinary pickups only, NP waits for drop-off', async () => {
  state.orders.push(pickup(1), pickup(2), client(3), pickup(4, [1], true), pickup(5, [1, 2]));
  await build();
  await toggle(steps().findIndex(s => s.warehouseId === 1));
  assert.deepEqual(writes[0].ids, [1, 2]);
  await toggle(steps().findIndex(s => s.warehouseId === 2));
  assert.deepEqual(writes[1].ids, [5]);
  await toggle(steps().findIndex(s => s.type === 'np_drop'));
  assert.deepEqual(writes[2].ids, [4]);
});

test('postponed parcel leaves the group, saved payload, label and PATCH', async () => {
  state.orders.push(pickup(1, [1], true), pickup(2, [1], true));
  await build();
  await toggle(0);
  state.orders[0].postponed_until = '2026-12-20';
  assert.equal(route.pruneRouteToOrders(), true);
  await route.commitRouteChange();
  const drop = state.driverLocations[0].route_data.steps[1];
  assert.deepEqual(drop.orderIds, [2]);
  assert.deepEqual(drop.closeOrderIds, [2]);
  assert.doesNotMatch(drop.subtitle, /box-1/);
  await toggle(1);
  assert.deepEqual(writes[0].ids, [2]);
  assert.equal(state.orders[0].status, 'new');
});

test('a concurrent postponement cannot be overwritten by the grouped PATCH', async () => {
  state.orders.push(pickup(1, [1], true), pickup(2, [1], true));
  await build();
  await toggle(0);
  remotePostponed = 2;
  await toggle(1);
  assert.deepEqual(writes[0].ids, [1]);
  assert.equal(steps()[1].done, false);
  assert.match(alerts.at(-1), /Состав задач/);
});

for (const failure of ['error', 'empty', 'missing branch', null]) {
  test('add form reports actual route result: ' + (failure || 'success'), async () => {
    state.orders.push(client(1));
    await build();
    const previous = steps();
    failSave = failure;
    state.selectedWhForOrder.add(1);
    if (failure === 'missing branch') {
      state.warehouses.pop();
      fields['ord-np-send'].checked = true;
    }
    await addOrder();
    assert.equal(state.orders.length, 2);
    if (!failure) return assert.equal(toasts.at(-1), 'Задача добавлена в маршрут');
    assert.doesNotMatch(toasts.at(-1), /добавлена в маршрут/);
    if (failure === 'missing branch') {
      assert.match(toasts.at(-1), /не все нужные точки/);
      assert.equal(route.countTasksOutsideRoute(), 1);
    } else {
      assert.match(toasts.at(-1), /Не удалось обновить маршрут/);
      assert.equal(steps(), previous);
    }
  });
}

test('v359 warehouse orderId must not bypass the remaining warehouse', async () => {
  state.orders.push(pickup(7, [1, 2]));
  state.driverLocations[0].route_data = {
    date: '2026-12-19',
    steps: [1, 2].map(warehouseId => ({
      type: 'warehouse', warehouseId, orderIds: [7], orderId: 7, done: false
    }))
  };
  route.hydrateSharedRouteFromDrivers();
  await toggle(0);
  assert.deepEqual(writes, []);
  await toggle(1);
  assert.deepEqual(writes, [{ ids: [7], status: 'delivered' }]);
});

test('NP drop cannot be closed with a missing pickup', async () => {
  state.orders.push(pickup(1, [1, 2], true));
  await build();
  await toggle(0);
  await toggle(steps().findIndex(s => s.type === 'np_drop'));
  assert.deepEqual(writes, []);
  assert.match(alerts.at(-1), /забор всех посылок/);
});

test('edit distinguishes a saved order from a failed route save', async () => {
  state.orders.push(pickup(1));
  await build();
  for (const key of ['title', 'address-group', 'address', 'coords', 'phone', 'note']) {
    fields['edit-ord-' + key] = { style: {} };
  }
  fields['edit-order-modal'] = { style: {} };
  openEditOrder(1);
  fields['edit-ord-note'].value = 'changed';
  failSave = 'error';
  await saveEditOrder();
  assert.equal(state.orders[0].note, 'changed');
  assert.match(toasts.at(-1), /Задача изменена.*Не удалось обновить маршрут/);
});

test('route save failure after a visit does not create an outside-route duplicate', async () => {
  state.orders.push(client(1));
  await build();
  failSave = 'error';
  await toggleOrderDelivered(1, true);
  assert.equal(state.orders[0].status, 'delivered');
  assert.equal(visits.length, 1);
  assert.equal(steps().find(s => s.type === 'client').visitId, 1);
  assert.match(alerts.at(-1), /Статус задачи сохранён.*маршрут/);
});

test('failed route sync on undo deletes only the specific visit', async () => {
  state.orders.push(client(1));
  await build();
  await toggleOrderDelivered(1, true);
  assert.equal(visits.length, 1);
  failSave = 'empty';
  await toggleOrderDelivered(1, false);
  assert.equal(state.orders[0].status, 'new');
  assert.deepEqual(visitDeletes, ['point_visits?id=eq.1']);
  assert.match(alerts.at(-1), /Статус задачи сохранён.*маршрут/);
});

test('a task outside the current route still records and removes its visit', async () => {
  state.orders.push(client(1));
  await build();
  state.orders.push(client(2));
  await toggleOrderDelivered(2, true);
  assert.deepEqual(visits.map(v => v.order_ids), [[2]]);
  await toggleOrderDelivered(2, false);
  assert.equal(visitDeletes.length, 1);
  assert.match(visitDeletes[0], /order_ids=cs\.\{2\}/);
  assert.deepEqual(alerts, []);
});
