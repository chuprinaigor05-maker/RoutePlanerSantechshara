import {
  state, sbRest, haptic, isPickupOnlyTask, getManagerDisplayName,
  canManageRoute, copyToClipboard, openTelegramChat
} from './state.js';
import { esc, normalizeUaPhone, toNumber, isValidLatLng } from './utils.js';
import {
  pruneRouteToOrders, commitRouteChange, clearAllRoutes
} from './route.js';
import { notify } from './notify.js';

// Выбирать менеджера задачи может только администратор
const canPickManager = () => state.currentUser?.role === 'admin' || state.currentUser?.is_admin === true;

export function setTaskMode(mode) {
  state.currentTaskMode = mode;
  const isPickup = mode === 'pickup';

  const delBtn = document.getElementById('mode-delivery-btn');
  const pickBtn = document.getElementById('mode-pickup-btn');
  if (delBtn && pickBtn) {
    delBtn.className = isPickup ? 'btn btn-outline' : 'btn btn-primary';
    pickBtn.className = isPickup ? 'btn btn-primary' : 'btn btn-outline';
  }

  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');

  if (addrGroup) addrGroup.style.display = isPickup ? 'none' : 'block';
  if (phoneGroup) phoneGroup.style.display = isPickup ? 'none' : 'block';

  if (isPickup) {
    if (noteLabel) noteLabel.textContent = 'Что забираем / комментарий (на завтра)';
    if (noteInput) noteInput.placeholder = 'Например: 2 инсталляции Geberit + сифоны, забрать в машину на завтра';
    if (whLabel) whLabel.textContent = 'С какого склада забрать товар на завтра?';
    if (submitBtn) submitBtn.textContent = 'Добавить забор со склада (на завтра)';
  } else {
    if (noteLabel) noteLabel.textContent = 'Комментарий / № заказа / сумма';
    if (noteInput) noteInput.placeholder = 'Заказ №4521, сумма 4200 грн, этаж, код';
    if (whLabel) whLabel.textContent = 'С каких складов нужно собрать товар?';
    if (submitBtn) submitBtn.textContent = 'Добавить заказ в базу';
  }

  haptic('select');
}

export function renderManagerSelect() {
  const select = document.getElementById('ord-manager-select');
  if (!select) return;
  const me = state.currentUser;

  if (!canPickManager()) {
    // Менеджер и водитель создают задачи только от своего имени
    select.innerHTML = me
      ? `<option value="${esc(me.telegram_id)}">${esc(me.full_name)} (вы)</option>`
      : '<option value="">—</option>';
    select.value = me ? String(me.telegram_id) : '';
    select.disabled = true;
    return;
  }

  select.disabled = false;
  const managers = state.appUsers.filter(u => u.is_active !== false);
  const currentSelected = select.value || (me ? String(me.telegram_id) : '');

  if (managers.length === 0) {
    select.innerHTML = '<option value="">— Без менеджера —</option>';
    return;
  }

  const roleLabel = { admin: 'Админ', driver: 'Водитель', manager: 'Менеджер' };
  select.innerHTML = managers.map(m =>
    `<option value="${esc(m.telegram_id)}">${esc(m.full_name)} (${roleLabel[m.role] || 'Менеджер'})</option>`
  ).join('');

  if (currentSelected && Array.from(select.options).some(o => o.value === String(currentSelected))) {
    select.value = String(currentSelected);
  } else if (me) {
    select.value = String(me.telegram_id);
  }
}

export const populateOrderManagerSelect = renderManagerSelect;

export function renderOrderWarehouseChips() {
  const container = document.getElementById('ord-wh-chips');
  if (!container) return;
  const filterVal = (document.getElementById('ord-wh-filter')?.value || '').trim().toLowerCase();

  const filtered = state.warehouses.filter(w =>
    !filterVal ||
    (w.name && w.name.toLowerCase().includes(filterVal)) ||
    (w.note && w.note.toLowerCase().includes(filterVal))
  );

  if (filtered.length === 0) {
    container.innerHTML = '<div style="font-size:12px; color:#6b7280;">Склады не найдены</div>';
    return;
  }

  container.innerHTML = filtered.map(w => {
    const idNum = Number(w.id);
    const active = state.selectedWhForOrder.has(idNum);
    return `
      <button type="button" class="wh-chip ${active ? 'selected' : ''}" data-act="toggleWh" data-id="${idNum}">
        ${active ? '✅' : '🏭'} ${esc(w.name)}
      </button>`;
  }).join('');
}

export function toggleOrderWarehouse(whId) {
  const num = Number(whId);
  if (state.selectedWhForOrder.has(num)) state.selectedWhForOrder.delete(num);
  else state.selectedWhForOrder.add(num);
  renderOrderWarehouseChips();
  haptic('select');
}

export async function loadOrders() {
  const data = await sbRest('orders?select=*&order=created_at.asc');
  state.orders = data || [];
  state.ordersLoaded = true;
  // Если в маршруте остались задачи, которых уже нет (удалены на другом устройстве) — убираем их.
  if (pruneRouteToOrders()) await commitRouteChange().catch(() => {});
  renderOrdersList();
}

export async function addOrder() {
  const isPickup = state.currentTaskMode === 'pickup';
  const note = document.getElementById('ord-note').value.trim();
  const whIds = Array.from(state.selectedWhForOrder).filter(id =>
    state.warehouses.some(w => Number(w.id) === Number(id))
  );
  const selectedManagerId = canPickManager()
    ? (document.getElementById('ord-manager-select')?.value || state.currentUser?.telegram_id || null)
    : (state.currentUser?.telegram_id || null);

  let address = '';
  let lat = null;
  let lng = null;
  let phone = '';

  if (isPickup) {
    if (whIds.length === 0) {
      alert('Выбери хотя бы один склад, с которого нужно забрать товар на завтра.');
      return;
    }
    const whNames = whIds.map(id => state.warehouses.find(w => Number(w.id) === Number(id)).name);
    address = `📦 Забор со склада: ${whNames.join(', ')}`;
    const firstWh = state.warehouses.find(w => Number(w.id) === Number(whIds[0]));
    lat = firstWh.lat;
    lng = firstWh.lng;
  } else {
    address = document.getElementById('ord-address').value.trim();
    phone = document.getElementById('ord-phone').value.trim();
    lat = toNumber(document.getElementById('ord-lat').value);
    lng = toNumber(document.getElementById('ord-lng').value);

    if (!address) {
      alert('Введи адрес клиента.');
      return;
    }
    if (!isValidLatLng(lat, lng)) {
      alert('Сначала нажми «🔍 Найти» и выбери адрес из списка или укажи точку на карте «📍».');
      return;
    }
  }

  const urgentEl = document.getElementById('ord-urgent');
  const isUrgent = urgentEl?.checked === true;

  const btn = document.getElementById('add-order-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Сохранение...';

  try {
    const inserted = await sbRest('orders', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([{
        address,
        client_phone: normalizeUaPhone(phone) || null,
        note: note || (isPickup ? 'Забрать на завтра' : null),
        lat,
        lng,
        warehouse_ids: whIds,
        status: 'new',
        manager_id: selectedManagerId ? Number(selectedManagerId) : null
      }])
    });

    if (inserted && inserted[0]) {
      state.orders.push(inserted[0]);
      renderOrdersList();
      if (isUrgent) notify('urgent', inserted[0].id, state.currentUser?.telegram_id);
    }
    if (urgentEl) urgentEl.checked = false;

    document.getElementById('ord-address').value = '';
    document.getElementById('ord-phone').value = '';
    document.getElementById('ord-note').value = '';
    document.getElementById('ord-lat').value = '';
    document.getElementById('ord-lng').value = '';
    document.getElementById('ord-coords-status').textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
    state.selectedWhForOrder.clear();
    renderOrderWarehouseChips();

    haptic('success');
  } catch (err) {
    alert('Ошибка добавления задачи: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = isPickup ? 'Добавить забор со склада (на завтра)' : 'Добавить заказ в базу';
  }
}

export function renderOrdersList() {
  const listEl = document.getElementById('orders-list');
  const countBadge = document.getElementById('orders-count');
  const listCount = document.getElementById('ord-list-count');
  const canRoute = canManageRoute();
  const buildBlock = document.getElementById('build-route-block');
  const clearBtn = document.getElementById('clear-orders-btn');

  if (countBadge) countBadge.textContent = `Задач: ${state.orders.length}`;
  if (listCount) listCount.textContent = state.orders.length;
  if (clearBtn) clearBtn.style.display = (canRoute && state.orders.length > 0) ? 'inline-block' : 'none';
  if (buildBlock) buildBlock.style.display = (canRoute && state.orders.length > 0) ? 'block' : 'none';

  if (!listEl) return;
  if (state.orders.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Задач на сегодня пока нет.<br>Добавь доставку клиенту или забор со склада.</div>';
    return;
  }

  listEl.innerHTML = state.orders.map((o, idx) => {
    const isPickup = isPickupOnlyTask(o);
    const whNames = (o.warehouse_ids || [])
      .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
      .filter(Boolean);
    const isDone = o.status === 'delivered';
    const phone = normalizeUaPhone(o.client_phone);
    const mgrName = getManagerDisplayName(o.manager_id);

    const managerBadge = mgrName
      ? `<span style="display:inline-block; background:#eff6ff; color:#1d4ed8; font-size:11px; font-weight:600; padding:2px 7px; border-radius:6px; margin-top:4px; margin-right:4px;">💼 ${esc(mgrName)}</span>`
      : '';

    const typeBadge = isPickup
      ? '<span style="display:inline-block; background:#fef3c7; color:#b45309; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px; margin-top:4px;">📦 Забор на завтра</span>'
      : '<span style="display:inline-block; background:#ecfdf5; color:#047857; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px; margin-top:4px;">🏠 Доставка</span>';

    const displayTitle = isPickup
      ? `Забор со склада: ${whNames.join(', ') || 'Склад'}`
      : (o.address || '');

    const clientActions = !isPickup
      ? `
        ${phone ? `<button type="button" class="wh-btn wh-btn-map" data-act="openChat" data-phone="${esc(phone)}">✈️ Чат (${esc(phone)})</button>` : ''}
        <button type="button" class="wh-btn wh-btn-edit" data-act="openReq" data-phone="${esc(phone)}">💳 Реквизиты</button>`
      : '';

    const editAction = canRoute
      ? `<button type="button" class="wh-btn wh-btn-edit" onclick="window.editOrder(${Number(o.id)})">✏️ Изменить</button>`
      : '';

    return `
      <div class="order-card ${isDone ? 'done' : ''}">
        <div class="order-top">
          <div class="order-num">${idx + 1}</div>
          <div style="flex:1; min-width:0;">
            <div class="order-address">${esc(displayTitle)}</div>
            <div>${typeBadge}${managerBadge}</div>
            ${o.note ? `<div class="order-note">📝 ${esc(o.note)}</div>` : ''}
            ${whNames.length > 0 ? `<div class="order-whs">🏭 Склады: ${esc(whNames.join(', '))}</div>` : ''}
            <div class="order-actions">
              <button type="button" class="wh-btn ${isDone ? 'wh-btn-edit' : 'wh-btn-map'}" data-act="toggleOrder" data-id="${Number(o.id)}" data-next="${isDone ? '0' : '1'}">${isDone ? '↩️ В работу' : '✅ Выполнено'}</button>
              ${clientActions}
              ${editAction}
              <button type="button" class="wh-btn wh-btn-del" data-act="deleteOrder" data-id="${Number(o.id)}">🗑</button>
            </div>
          </div>
        </div>
      </div>`;
  }).join('');
}

/** Редактирование задачи: адрес и координаты, телефон, комментарий. Для заборов со склада меняется только комментарий. */
export async function editOrder(orderId) {
  if (!canManageRoute()) return;
  const order = state.orders.find(o => Number(o.id) === Number(orderId));
  if (!order) return;
  const isPickup = isPickupOnlyTask(order);
  const patch = {};

  if (!isPickup) {
    const addrInput = prompt('Адрес клиента:', order.address || '');
    if (addrInput === null) return;
    const newAddress = addrInput.trim();
    if (!newAddress) {
      alert('Адрес не может быть пустым.');
      return;
    }

    if (newAddress !== order.address) {
      const coordsInput = prompt('Новые координаты "широта, долгота" (например: 50.4501, 30.5234). Без них адрес менять нельзя:', '');
      if (coordsInput === null) return;
      const parts = coordsInput.split(',').map(s => toNumber(s.trim()));
      if (parts.length !== 2 || !isValidLatLng(parts[0], parts[1])) {
        alert('Неверный формат координат. Пример: 50.4501, 30.5234');
        return;
      }
      patch.address = newAddress;
      patch.lat = parts[0];
      patch.lng = parts[1];
    }

    const phoneInput = prompt('Телефон клиента (пусто — удалить):', order.client_phone || '');
    if (phoneInput === null) return;
    if (phoneInput.trim()) {
      const normalized = normalizeUaPhone(phoneInput);
      if (!normalized) {
        alert('Телефон некорректен. Пример: +380501234567');
        return;
      }
      patch.client_phone = normalized;
    } else {
      patch.client_phone = null;
    }
  }

  const noteInput = prompt(isPickup ? 'Комментарий / что забираем:' : 'Комментарий / № заказа / сумма:', order.note || '');
  if (noteInput === null) return;
  patch.note = noteInput.trim() || null;

  try {
    await sbRest(`orders?id=eq.${Number(orderId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
    Object.assign(order, patch);
    renderOrdersList();
    haptic('success');

    const inRoute = state.builtRouteSteps.some(st =>
      Number(st.orderId) === Number(orderId) ||
      (st.orderIds || []).map(Number).includes(Number(orderId))
    );
    if (inRoute) alert('Задача изменена. Чтобы маршрут показал новые данные, пересчитай его.');
  } catch (err) {
    alert('Ошибка сохранения задачи: ' + err.message);
  }
}

// Делаем функцию доступной из onclick в HTML
window.editOrder = editOrder;

export async function toggleOrderDelivered(orderId, markDelivered) {
  try {
    await sbRest(`orders?id=eq.${Number(orderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: markDelivered ? 'delivered' : 'new' })
    });
    const target = state.orders.find(o => Number(o.id) === Number(orderId));
    if (target) target.status = markDelivered ? 'delivered' : 'new';
    renderOrdersList();
    haptic('light');
  } catch (err) {
    alert('Ошибка обновления статуса: ' + err.message);
  }
}

export async function deleteOrder(orderId) {
  if (!confirm('Удалить эту задачу?')) return;
  try {
    await sbRest(`orders?id=eq.${Number(orderId)}`, { method: 'DELETE' });
    state.orders = state.orders.filter(o => Number(o.id) !== Number(orderId));
    renderOrdersList();
    if (pruneRouteToOrders()) {
      await commitRouteChange();
      alert('Задача удалена из маршрута. Пересчитай маршрут, чтобы обновить номера точек.');
    }
    haptic('medium');
  } catch (err) {
    alert('Ошибка удаления задачи: ' + err.message);
  }
}

export async function clearAllOrders() {
  if (!canManageRoute()) return;
  if (!confirm('Удалить все задачи на сегодня и сбросить маршрут у всех водителей?')) return;
  try {
    await sbRest('orders?id=gt.0', { method: 'DELETE' });
    state.orders = [];
    await clearAllRoutes();
    renderOrdersList();
  } catch (err) {
    alert('Ошибка очистки задач: ' + err.message);
  }
}

// ---------- Реквизиты ФОП ----------

export function openRequisitesModal(phone) {
  state.activeChatPhoneForModal = normalizeUaPhone(phone || '');
  const modal = document.getElementById('req-modal');
  const listEl = document.getElementById('req-modal-list');
  const hintEl = document.getElementById('req-modal-hint');
  if (!modal || !listEl) return;

  if (hintEl) {
    hintEl.textContent = state.activeChatPhoneForModal
      ? `Нажми на ФОП — реквизиты скопируются, и откроется чат с клиентом (${state.activeChatPhoneForModal}).`
      : 'Нажми на ФОП — реквизиты скопируются в буфер обмена.';
  }

  if (!state.requisites || state.requisites.length === 0) {
    listEl.innerHTML = '<div style="font-size:13px; color:#6b7280; padding:12px 0;">Реквизиты ФОП пока не добавлены. Добавь их во вкладке «👑 Админ».</div>';
  } else {
    listEl.innerHTML = state.requisites.map((r, idx) => `
      <div data-act="pickReq" data-idx="${idx}" style="border:1px solid #d1d5db; border-radius:12px; padding:12px; margin-bottom:10px; cursor:pointer;">
        <div style="font-weight:700; font-size:14px; margin-bottom:4px;">💳 ${esc(r.fop_name)}</div>
        <div style="font-size:12px; color:#4b5563; white-space:pre-line;">${esc(r.details)}</div>
      </div>`).join('');
  }

  modal.style.display = 'flex';
}

export function closeRequisitesModal() {
  const modal = document.getElementById('req-modal');
  if (modal) modal.style.display = 'none';
  state.activeChatPhoneForModal = '';
}

export async function selectAndCopyRequisite(idx) {
  const item = state.requisites[idx];
  if (!item) return;
  const phone = state.activeChatPhoneForModal;
  const ok = await copyToClipboard(item.details || item.fop_name || '');
  if (ok) haptic('success');
  closeRequisitesModal();
  if (phone) openTelegramChat(phone);
  else alert(ok ? 'Реквизиты скопированы' : 'Не удалось скопировать. Выдели текст вручную.');
}
