import { state, sbRest, canManageWarehouses, showToast } from './state.js';
import { esc } from './utils.js';

let rows = [];
let busy = false;

function node(id) { return document.getElementById(id); }

function render() {
  const target = node('admin-cargo-list');
  if (!target) return;
  const query = (node('admin-cargo-search')?.value || '').toLowerCase();
  const filtered = rows.filter(r => {
    const text = [r.products?.sku, r.products?.name, r.driver_id, r.orders?.id].join(' ').toLowerCase();
    return !query || text.includes(query);
  });
  target.innerHTML = filtered.length ? filtered.map(r => {
    const p = r.products || {};
    return '<article class="card cargo-product"><div class="cargo-line"><strong>' + esc(p.name || 'Без названия') + '</strong><span class="tag">' + esc(p.sku || 'без артикула') + '</span></div>' +
      '<div class="cargo-meta">Водитель: ' + esc(r.driver_id) + ' · Остаток: ' + esc(r.quantity) + ' · ' + esc(r.warehouses?.name || 'без склада') + (r.orders?.id ? ' · Заказ №' + esc(r.orders.id) : '') + '</div>' +
      '<div class="cargo-actions"><button data-admin-cargo-act="minus" data-id="' + r.id + '">−1</button><button data-admin-cargo-act="deliver" data-id="' + r.id + '">Доставлено</button><button data-admin-cargo-act="return" data-id="' + r.id + '">Вернуть</button></div></article>';
  }).join('') : '<div class="card empty-state">Груз не найден</div>';
}

async function operation(id, op) {
  if (busy) return;
  busy = true;
  try {
    const r = rows.find(x => Number(x.id) === Number(id));
    if (!r) return;
    await sbRest('rpc/apply_cargo_operation', {
      method: 'POST',
      body: JSON.stringify({
        p_idempotency_key: crypto.randomUUID(),
        p_cargo_id: Number(id),
        p_operation: op === 'minus' ? 'adjust' : op,
        p_quantity: op === 'minus' ? Number(r.quantity) - 1 : null,
        p_reason: 'Административная корректировка'
      })
    });
    showToast('Операция выполнена');
    await refreshAdminCargo();
  } catch (e) {
    const status = node('admin-cargo-status');
    if (status) status.textContent = 'Ошибка: ' + e.message;
  } finally { busy = false; }
}

export async function refreshAdminCargo() {
  if (!canManageWarehouses()) return;
  const status = node('admin-cargo-status');
  if (status) status.textContent = 'Загрузка…';
  try {
    rows = await sbRest('cargo_items?select=id,driver_id,product_id,quantity,warehouse_id,order_id,status,loaded_at,products(sku,name),warehouses(name),orders(id)&status=eq.loaded&order=updated_at.desc');
    render();
    if (status) status.textContent = 'Строк: ' + rows.length;
  } catch (e) { if (status) status.textContent = 'Ошибка: ' + e.message; }
}

export function initAdminCargo() {
  node('admin-cargo-search')?.addEventListener('input', render);
  node('admin-cargo-refresh')?.addEventListener('click', refreshAdminCargo);
  node('admin-cargo-list')?.addEventListener('click', e => {
    const b = e.target.closest('[data-admin-cargo-act]');
    if (b) operation(b.dataset.id, b.dataset.adminCargoAct);
  });
}
