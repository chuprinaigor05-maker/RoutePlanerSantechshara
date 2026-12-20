// Node >=22.15. Run: node --test tests/route.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const state = {};
const alerts = [], toasts = [], writes = [], visits = [], visitDeletes = [];
let failSave, remotePostponed, failStatus;
const completionButton = { disabled: false };
const fields = {};
globalThis.document = {
  getElementById: id => fields[id],
  querySelectorAll: () => [completionButton]
};
globalThis.window = {};
globalThis.alert = msg => alerts.push(msg);
globalThis.fetch = async () => ({ ok: true, json: async () => ({ routes: [{ duration: '60s' }] }) });

async function sbRest(path, options = {}) {
  const body = options.body && JSON.parse(options.body);
  if (path.startsWith('orders?id=eq.')) {
    if (failStatus) throw Error('offline');
    if (body?.status) writes.push({ ids: [Number(path.split('eq.')[1])], status: body.status });
    return null;
  }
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
    export const getEffectiveRadiusKm = () => 10, isDriverOnline = () => true;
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
const { drawRouteOnMapAndList } = await import('../js/ui-map.js');
const { deleteOrder, addOrder, openEditOrder, saveEditOrder, toggleOrderDelivered } = await import('../js/ui-orders.js');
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
  failSave = remotePostponed = failStatus = null;
  completionButton.disabled = false;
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

test('two taps on the route create one status update and one visit', async () => {
  state.orders.push(pickup(1));
  await build();
  await Promise.all([toggle(0), toggle(0)]);
  assert.equal(writes.length, 1);
  assert.equal(visits.length, 1);
  assert.equal(steps()[0].done, true);
  await Promise.all([toggle(0), toggle(0)]);
  assert.equal(writes.length, 2);
  assert.equal(visitDeletes.length, 1);
});

test('a second tap cannot undo a warehouse visit while it is saving', async () => {
  state.orders.push(client(1));
  await build();
  await Promise.all([toggle(0), toggle(0)]);
  assert.equal(steps()[0].done, true);
  assert.equal(visits.length, 1);
});

test('completion from the list locks the route and the list until saved', async () => {
  state.orders.push(pickup(1));
  await build();
  const first = toggleOrderDelivered(1, true);
  const disabled = completionButton.disabled;
  await Promise.all([first, toggle(0), toggleOrderDelivered(1, true)]);
  assert.equal(writes.length, 1);
  assert.equal(visits.length, 1);
  assert.equal(disabled, true);
  assert.equal(completionButton.disabled, false);
  assert.equal(state.routeBusy, false);
});

test('outside-route completion unlocks after a failed PATCH and accepts a retry once', async () => {
  state.orders.push(client(1));
  failStatus = true;
  await toggleOrderDelivered(1, true);
  assert.match(alerts.at(-1), /offline/);
  assert.equal(completionButton.disabled, false);
  failStatus = false;
  await Promise.all([toggleOrderDelivered(1, true), toggleOrderDelivered(1, true)]);
  assert.equal(writes.length, 1);
  assert.equal(visits.length, 1);
});

test('a fast double tap cannot complete the next stop after a redraw', async () => {
  state.orders.push(client(1));
  await build();
  const tap = timeStamp => ({ timeStamp, detail: 1, clientX: 120, clientY: 340 });
  await route.toggleStepDone(0, tap(1000));
  await route.toggleStepDone(1, tap(1100));
  assert.equal(steps()[1].done, false);
  await route.toggleStepDone(1, tap(1500));
  assert.equal(steps()[1].done, true);
});

test('a route rebuild and a completion cannot overwrite each other', async () => {
  state.orders.push(pickup(1));
  const pending = build();
  await Promise.all([pending, toggleOrderDelivered(1, true)]);
  assert.equal(writes.length, 0);
  const saving = toggle(0);
  const result = await build();
  await saving;
  assert.equal(result.ok, false);
  assert.equal(steps()[0].done, true);
});

const minute = 60_000;
const start = Date.parse('2026-12-19T08:00:00Z');

test('manual rebuild before stop one preserves the original start in storage', async t => {
  t.mock.method(Date, 'now', () => start);
  state.orders.push(client(1));
  await build();
  Date.now.mock.mockImplementation(() => start + 12 * minute);
  await route.buildOptimalRoute();
  assert.equal(state.driverLocations[0].route_data.startedAt, start);
  assert.equal(state.routeStartedAt, start);
});

test('auto rebuild on arrival keeps drive and onsite time across a reload', async t => {
  t.mock.method(Date, 'now', () => start);
  state.orders.push(client(1));
  await build();
  steps()[0].arrivedAt = start + 15 * minute;
  state.orders.push(client(2));
  Date.now.mock.mockImplementation(() => start + 18 * minute);
  await build();
  route.resetLocalRoute();
  route.hydrateSharedRouteFromDrivers();
  Date.now.mock.mockImplementation(() => start + 20 * minute);
  await toggle(0);
  assert.deepEqual(route.stepTiming(0), {
    isFirst: true, total: 20 * minute, drive: 15 * minute, onsite: 5 * minute
  });
  assert.equal(visits[0].drive_min, 15);
  assert.equal(visits[0].onsite_min, 5);
});

test('same stops with a new cloud start replace the previous timer', async () => {
  state.orders.push(client(1));
  await build();
  const saved = state.driverLocations[0].route_data;
  saved.startedAt = start;
  route.hydrateSharedRouteFromDrivers();
  saved.startedAt = start + minute;
  route.hydrateSharedRouteFromDrivers();
  assert.equal(state.routeStartedAt, start + minute);
});

for (const reason of ['different driver', 'previous day', 'finished route']) {
  test('a fresh route resets the start and arrival after ' + reason, async t => {
    t.mock.method(Date, 'now', () => start);
    state.orders.push(client(1));
    await build();
    steps()[0].arrivedAt = start + minute;
    if (reason === 'different driver') state.routeOwnerId = 2;
    if (reason === 'previous day') state.activeRouteDate = '2026-12-18';
    if (reason === 'finished route') {
      globalThis.confirm = () => true;
      try { await route.finishMyRoute(); } finally { delete globalThis.confirm; }
    }
    Date.now.mock.mockImplementation(() => start + 30 * minute);
    await build();
    assert.equal(state.routeStartedAt, start + 30 * minute);
    assert.equal(steps()[0].arrivedAt, undefined);
  });
}

async function removeOrder(id) {
  globalThis.confirm = () => true;
  try { await deleteOrder(id); } finally { delete globalThis.confirm; }
  assert.deepEqual(alerts, []);
}

function delivery(id) {
  return {
    type: 'client', orderId: id, orderIds: [id], rawAddress: 'Client ' + id,
    lat: 50 + id / 10, lng: 30, title: 'Доставка (точка №' + id + '): Client ' + id
  };
}

function loadThreeStops(driverId = 1) {
  state.orders.push(client(1), client(2), client(3));
  state.driverLocations[0] = {
    driver_id: driverId,
    route_data: {
      date: '2026-12-19', start: { lat: 50, lng: 30 },
      steps: [delivery(1), { ...delivery(2), pinned: true, pinPos: 2 }, delivery(3)]
    }
  };
  route.hydrateSharedRouteFromDrivers();
}

test('deleting a stop shifts the saved pin and keeps it in place on rebuild', async () => {
  loadThreeStops();
  await removeOrder(1);
  assert.match(steps()[0].title, /№1/);
  assert.equal(state.driverLocations[0].route_data.steps[0].pinPos, 1);
  await build();
  assert.equal(steps()[0].orderId, 2);
});

test('deleting a delivery updates its shared warehouse and remaining delivery', async () => {
  state.orders.push(client(1), client(2));
  await build();
  const removed = steps()[1].orderId;
  await removeOrder(removed);
  assert.equal(steps().length, 2);
  assert.match(steps()[0].subtitle, /точка №2/);
  assert.ok(!steps()[0].subtitle.includes('Client ' + removed));
  assert.match(steps()[1].title, /№2/);
});

test('removal updates the shared view without rewriting another driver’s saved stops', async () => {
  loadThreeStops(2);
  const original = structuredClone(state.driverLocations[0].route_data);
  await removeOrder(1);
  assert.deepEqual(steps().map(s => s.orderId), [2, 3]);
  assert.match(steps()[0].title, /№1/);
  assert.deepEqual(state.driverLocations[0].route_data, original);
});

test('driver popup and GPS payload use filtered numbering before route refresh', () => {
  loadThreeStops();
  state.orders.shift();
  assert.match(route.getNextTargetForDriver(state.driverLocations[0]).title, /№1/);
  assert.match(route.getOwnRoutePayload().steps[0].title, /№1/);
  assert.match(state.driverLocations[0].route_data.steps[1].title, /№2/);
});

test('deleting the last stop removes old map markers', async () => {
  state.orders.push(pickup(1));
  await build();
  let cleared = false;
  route.registerRouteCallbacks({ onClearOverlays: () => { cleared = true; } });
  try {
    await removeOrder(1);
    assert.equal(steps().length, 0);
    assert.equal(cleared, true);
  } finally { route.registerRouteCallbacks({}); }
});

test('map numbers follow the list even when a stop has no usable coordinates', async () => {
  const labels = [];
  globalThis.google = { maps: {
    LatLngBounds: class { extend() {} },
    SymbolPath: {}, Polyline: class {},
    Marker: class {
      constructor(options) { labels.push(options.label.text); }
      addListener() {}
    }
  } };
  state.gmap = {};
  state.gRouteOverlays = [];
  try {
    await drawRouteOnMapAndList({ lat: 50, lng: 30 },
      [{ ...delivery(1), lat: null }, delivery(2)], false);
    assert.deepEqual(labels, ['S', '2']);
  } finally { delete globalThis.google; }
});
