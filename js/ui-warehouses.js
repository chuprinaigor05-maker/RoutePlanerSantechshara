import { CONFIG } from './config.js';
import { state, tg, sbRest, canManageWarehouses } from './state.js';
import { renderOrderWarehouseChips } from './ui-orders.js';
import { renderWarehousesOnMap } from './ui-map.js';

export function populateStartSelect() {
  const sel = document.getElementById('start-point-select');
  if (!sel) return;
  const currentVal = sel.value;
  sel.innerHTML = `
    <option value="gps">📡 Моя текущая геопозиция (GPS)</option>
    <option value="obolonsky">🏠 ${CONFIG.DEFAULT_START.label}</option>
    ${state.warehouses.map(w => `<option value="wh_${w.id}">🏭 Старт со склада: ${w.name}</option>`).join('')}
  `;
  if ([...sel.options].some(o => o.value === currentVal)) sel.value = currentVal;
}

export async function loadWarehouses() {
  const data = await sbRest('warehouses?select=*&order=id.asc');
  state.warehouses = data || [];
  const countEl = document.getElementById('wh-count-tab');
  if (countEl) countEl.textContent = state.warehouses.length;
  renderWarehousesList();
  renderWarehousesOnMap();
  renderOrderWarehouseChips();
  populateStartSelect();
}

export function renderWarehousesList() {
  const query = (document.getElementById('wh-search')?.value || '').toLowerCase().trim();
  const listEl = document.getElementById('warehouses-list');
  if (!listEl) return;

  const isAdmin = canManageWarehouses();

  const filtered = state.warehouses.filter(w =>
    w.name.toLowerCase().includes(query) ||
    (w.phone && w.phone.toLowerCase().includes(query)) ||
    (w.note && w.note.toLowerCase().includes(query))
  );

  const readOnlyNotice = !isAdmin
    ? `<div style="font-size:12px; color:#6b7280; background:rgba(128,128,128,0.08); padding:8px 12px; border-radius:8px; margin-bottom:10px;">🔒 База складов в режиме просмотра (редактирование доступно только администратору)</div>`
    : '';

  if (filtered.length === 0) {
    listEl.innerHTML = readOnlyNotice + '<div style="text-align:center; color:#888; font-size:13px; padding:20px;">Склады не найдены.</div>';
    return;
  }

  listEl.innerHTML = readOnlyNotice + filtered.map(w => {
    const safePhone = (w.phone || '').replace(/'/g, "\\'");
    const adminBtns = isAdmin
      ? `
        <button type="button" class="wh-btn wh-btn-edit" onclick="window.editWarehouse(${w.id})">✏️ Изм.</button>
        <button type="button" class="wh-btn wh-btn-del" onclick="window.deleteWarehouse(${w.id})">🗑️</button>
      `
      : '';

    return `
      <div class="wh-item">
        <div class="wh-header">
          <div class="wh-name">🏭 ${w.name}</div>
        </div>
        ${w.note ? `<div class="wh-note-badge">🔑 ${w.note}</div>` : ''}
        ${w.phone ? `
          <div class="wh-phone-row">
            <span class="wh-phone-text">📞 ${w.phone}</span>
            <button type="button" class="wh-copy-btn" onclick="window.copyText('${safePhone}', this)">📋 Копировать</button>
          </div>
        ` : ''}
        <div class="wh-meta">🌐 ${w.lat}, ${w.lng}</div>
        <div class="wh-actions">
          <button type="button" class="wh-btn wh-btn-map" onclick="window.focusPoint(${w.lat}, ${w.lng})">📍 Карта</button>
          <button type="button" class="wh-btn wh-btn-nav" onclick="window.openExternalNav(${w.lat}, ${w.lng})">🧭 Ехать</button>
          ${adminBtns}
        </div>
      </div>
    `;
  }).join('');
}

export async function saveWarehouse() {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: изменять список складов может только администратор.');
    return;
  }

  const editId = document.getElementById('wh-edit-id').value;
  const name = document.getElementById('wh-name').value.trim();
  const phone = document.getElementById('wh-phone').value.trim();
  const coordsRaw = document.getElementById('wh-coords').value.trim();
  const note = document.getElementById('wh-note').value.trim();

  if (!name || !coordsRaw) {
    alert('Укажи название склада и координаты!');
    return;
  }
  const parts = coordsRaw.split(',').map(s => parseFloat(s.trim()));
  if (parts.length !== 2 || isNaN(parts[0]) || isNaN(parts[1])) {
    alert('Неверный формат координат.');
    return;
  }

  try {
    if (editId) {
      await sbRest(`warehouses?id=eq.${editId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, phone, lat: parts[0], lng: parts[1], note })
      });
    } else {
      await sbRest('warehouses', {
        method: 'POST',
        body: JSON.stringify([{ name, phone, lat: parts[0], lng: parts[1], note }])
      });
    }

    resetWhForm();
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка сохранения склада: ' + err.message);
  }
}

export function editWarehouse(id) {
  if (!canManageWarehouses()) return;
  const w = state.warehouses.find(item => Number(item.id) === Number(id));
  if (!w) return;
  document.getElementById('wh-edit-id').value = w.id;
  document.getElementById('wh-name').value = w.name || '';
  document.getElementById('wh-phone').value = w.phone || '';
  document.getElementById('wh-coords').value = `${w.lat}, ${w.lng}`;
  document.getElementById('wh-note').value = w.note || '';
  document.getElementById('form-title').textContent = `✏️ Редактировать: ${w.name}`;
  document.getElementById('save-wh-btn').textContent = 'Сохранить изменения';
  document.getElementById('cancel-edit-btn').style.display = 'inline-flex';
  toggleAddForm(true);
  document.getElementById('warehouses-scroll').scrollTo({ top: 0, behavior: 'smooth' });
}

export async function deleteWarehouse(id) {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: удалять склады может только администратор.');
    return;
  }
  if (!confirm('Удалить этот склад из общей базы?')) return;
  try {
    await sbRest(`warehouses?id=eq.${id}`, { method: 'DELETE' });
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка удаления склада: ' + err.message);
  }
}

export function toggleAddForm(forceOpen = null) {
  if (!canManageWarehouses()) return;
  const body = document.getElementById('add-form-body');
  const arrow = document.getElementById('form-arrow');
  const shouldOpen = forceOpen !== null ? forceOpen : !body.classList.contains('open');
  body.classList.toggle('open', shouldOpen);
  arrow.textContent = shouldOpen ? '▲' : '▼';
}

export function resetWhForm() {
  document.getElementById('wh-edit-id').value = '';
  document.getElementById('wh-name').value = '';
  document.getElementById('wh-phone').value = '';
  document.getElementById('wh-coords').value = '';
  document.getElementById('wh-note').value = '';
  document.getElementById('form-title').textContent = '➕ Добавить новый склад';
  document.getElementById('save-wh-btn').textContent = 'Сохранить в облако';
  document.getElementById('cancel-edit-btn').style.display = 'none';
  toggleAddForm(false);
}
