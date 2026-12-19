// Run with Node >=22.15: node --test tests/*.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const day = '2026-12-19';
const state = {};
let active, requests, read;
const list = {}, status = {};
const screen = { classList: { contains: () => active } };
globalThis.document = {
  getElementById: id => ({ 'screen-cargo': screen, 'legacy-status': status, 'legacy-list': list })[id],
  querySelectorAll: () => []
};
globalThis.cargoFixture = {
  state, getToday: () => day, canManageRoute: () => state.currentUser.role !== 'manager',
  isPickupOnlyTask: o => Boolean(o?.address?.startsWith('📦 Забор со склада')),
  isPostponed: o => o.postponed_until > day,
  sbRest: async (path, options) => {
    assert.equal(options, undefined);
    requests.push(path);
    return read(path);
  }
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== './state.js') return next(specifier, context);
    const mock = 'export const { state, getToday, canManageRoute, isPickupOnlyTask, isPostponed, sbRest } = globalThis.cargoFixture;';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mock) };
  }
});
const { cargoLoads, cargoRows, cargoHtml, refreshCargo, setCargoView } = await import('../js/ui-cargo-legacy.js');
hooks.deregister();

const visit = (warehouse_id, ...order_ids) => ({
  driver_id: 7, visit_date: day, kind: 'warehouse', warehouse_id, order_ids
});
const order = (id, patch) => ({ id, warehouse_ids: [1], address: 'Киев', status: 'new', ...patch });
const pickup = { address: '📦 Забор со склада: Laris', status: 'delivered' };
const manifest = (visits, orders) => cargoRows(cargoLoads(visits, 7, day), orders);

beforeEach(() => {
  Object.assign(state, {
    currentUser: { role: 'driver', telegram_id: 7 }, routeOwnerId: 7, activeRouteDate: day,
    builtRouteSteps: [], warehouses: [{ id: 1, name: 'Laris' }, { id: 2, name: 'Ravak' }]
  });
  active = true;
  requests = [];
  read = path => path.startsWith('orders?') ? [order(10)] : [visit(1, 10)];
});

test('only own warehouse pickups today count, including completed steps without a recorded visit', () => {
  state.builtRouteSteps = [
    { type: 'warehouse', done: true, orderIds: [1], warehouseId: 1 },
    { type: 'warehouse', done: false, orderIds: [2], warehouseId: 1 }
  ];
  const visits = [
    { ...visit(1, 3), driver_id: 8 }, { ...visit(1, 4), visit_date: '2026-12-18' },
    { ...visit(1, 5), kind: 'client' }, { ...visit(1, 6), kind: 'np' }
  ];
  assert.deepEqual([...cargoLoads(visits, 7, day).keys()], [1]);
  state.routeOwnerId = 8;
  assert.equal(cargoLoads(visits, 7, day).size, 0);
});

test('partial load, shared warehouse, repeated visit and two grouping modes', () => {
  const orders = [order(1, { warehouse_ids: [1, 2] }), order(2)];
  const visits = [visit(1, 1, 2), visit(1, 1)];
  assert.deepEqual(manifest(visits, orders)[0].missing, ['Ravak']);
  const rows = manifest([...visits, visit(2, 1)], orders);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].missing, []);
  assert.equal(rows[0].warehouses.length, 2);
  assert.equal(cargoHtml(rows, false).match(/Заказ №1/g).length, 1);
  assert.equal(cargoHtml(rows, true).match(/Заказ №1/g).length, 2);
});

test('delivery and NP remove goods, tomorrow pickup stays after finishing the route', () => {
  state.routeOwnerId = null;
  const orders = [order(1, { status: 'delivered' }), order(2, { ...pickup, np_send: true }),
    order(3, pickup), order(4, { ...pickup, np_send: true, status: 'new' })];
  const rows = manifest([visit(1, 1, 2, 3, 4)], orders);
  assert.deepEqual(rows.map(r => r.type), ['На завтра', 'Новая почта']);
  assert.equal(manifest([], orders).length, 0);
  orders[0].status = 'new';
  assert.equal(manifest([visit(1, 1)], orders)[0].id, 1);
});

test('refused, postponed, archived, reassigned and missing tasks require verification', () => {
  const rows = manifest([visit(1, 1, 2, 3, 4, 5)], [
    order(1, { status: 'cancelled', archived_at: day }), order(2, { postponed_until: '2026-12-20' }),
    order(3, { archived_at: day }), order(4, { warehouse_ids: [2] })
  ]);
  assert.equal(rows.length, 5);
  assert.ok(rows.every(r => r.check));
  assert.match(cargoHtml(rows, true), /Проверить · 5/);
});

test('escape free text from orders and warehouses', () => {
  state.warehouses[0].name = '<b>warehouse</b>';
  const rows = manifest([visit(1, 1)], [order(1, { note: '<img>', address: '<script>' })]);
  for (const mode of [true, false]) assert.doesNotMatch(cargoHtml(rows, mode), /<(img|script|b)>/);
});

test('inactive tab and managers never fetch cargo', async () => {
  active = false;
  await refreshCargo();
  active = true;
  state.currentUser.role = 'manager';
  await refreshCargo();
  assert.equal(requests.length, 0);
});

test('read-only requests filter by date and driver, paginate visits and batch unique IDs', async () => {
  read = path => {
    if (path.startsWith('orders?')) return [];
    return path.endsWith('offset=0') ? Array.from({ length: 100 }, (_, i) => visit(1, i + 1)) : [visit(1, 101)];
  };
  await refreshCargo();
  assert.match(requests[0], /driver_id=eq.7&visit_date=eq.2026-12-19&kind=eq.warehouse/);
  assert.match(requests[1], /offset=100/);
  assert.equal(requests.filter(p => p.startsWith('orders?')).length, 3);
  assert.match(list.innerHTML, /Проверить · 101/);
});

test('newer refresh wins and failed refresh keeps the last successful list', async t => {
  const pending = Promise.withResolvers();
  read = () => pending.promise;
  const first = refreshCargo();
  read = path => path.startsWith('orders?') ? [order(10)] : [visit(1, 10)];
  await refreshCargo();
  pending.resolve([]);
  await first;
  assert.match(list.innerHTML, /Заказ №10/);
  setCargoView('warehouse');
  assert.match(list.innerHTML, /Laris/);
  t.mock.method(console, 'warn', () => {});
  read = () => { throw Error('offline'); };
  await refreshCargo();
  assert.match(status.textContent, /Нет обновления/);
  assert.match(list.innerHTML, /Заказ №10/);
  state.currentUser.telegram_id = 8;
  await refreshCargo();
  assert.equal(list.innerHTML, '');
});
