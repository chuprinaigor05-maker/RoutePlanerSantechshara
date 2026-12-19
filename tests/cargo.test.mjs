import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const day = '2026-12-19';
const state = { currentUser: { role: 'driver', telegram_id: 7 }, warehouses: [{ id: 1, name: 'Laris' }, { id: 2, name: 'Ravak' }], activeRouteDate: day, routeOwnerId: 7, builtRouteSteps: [] };
globalThis.cargoFixture = {
  state, getToday: () => day, canManageRoute: () => true,
  sbRest: async () => []
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== './state.js') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export const {state,getToday,canManageRoute,sbRest}=globalThis.cargoFixture;') };
  }
});
const { cargoLoads, cargoRows, cargoHtml } = await import('../js/ui-cargo.js');
hooks.deregister();

const visit = (warehouse_id, ...order_ids) => ({ driver_id: 7, visit_date: day, kind: 'warehouse', warehouse_id, order_ids });
const order = (id, patch = {}) => ({ id, warehouse_ids: [1], address: 'Kyiv', status: 'new', ...patch });

test('loads persist by driver/day and completed route steps are included', () => {
  state.builtRouteSteps = [{ type: 'warehouse', done: true, orderIds: [2], warehouseId: 2 }];
  const loads = cargoLoads([visit(1, 1)], 7, day);
  assert.deepEqual([...loads.keys()], [1, 2]);
  assert.equal(loads.get(1).has(1), true);
});

test('partial pickup exposes missing warehouses and repeated visits stay deduplicated', () => {
  state.builtRouteSteps = [];
  const rows = cargoRows(cargoLoads([visit(1, 10), visit(1, 10)], 7, day), [order(10, { warehouse_ids: [1, 2] })]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].missing, ['Ravak']);
});

test('delivery and returns are represented as persistent product operations, not date-only rows', () => {
  const rows = cargoRows(cargoLoads([visit(1, 1, 2)], 7, day), [order(1, { status: 'delivered' }), order(2, { address: '📦 Забор со склада', status: 'new' })]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.type));
});

test('cargo HTML escapes product/order text', () => {
  const html = cargoHtml([{ id: '<x>', warehouses: [{ id: 1, name: '<b>' }], check: '', note: '<img>' }], false);
  assert.doesNotMatch(html, /<(x|b|img)>/);
});
