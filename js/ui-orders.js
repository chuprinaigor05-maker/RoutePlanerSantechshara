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

// Выбранное отделение Новой почты для режима «Новая почта» (одно на задачу)
let selectedNpBranchId = null;

const SUBMIT_LABELS = {
  delivery: 'Добавить заказ в базу',
  pickup: 'Добавить забор со склада (на завтра)',
  np: 'Добавить отправку НП'
};

export function setTaskMode(mode) {
  state.currentTaskMode = mode;
  const isPickup = mode === 'pickup';
  const isNp = mode === 'np';
  const isWarehouseMode = isPickup || isNp;

  const modeButtons = { delivery: 'mode-delivery-btn', pickup: 'mode-pickup-btn', np: 'mode-np-btn' };
  Object.entries(modeButtons).forEach(([key, id]) => {
    const btn = document.getElementById(id);
    if (btn) btn.className = key === mode ? 'btn btn-primary' : 'btn btn-outline';
  });

  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const npBranchGroup = document.getElementById('np-branch-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');

  if (addrGroup) addrGroup.style.display = isWarehouseMode ? 'none' : 'block';
  if (phoneGroup) phoneGroup.style.display = isWarehouseMode ? 'none' : 'block';
  if (npBranchGroup) npBranchGroup.style.display = isNp ? 'block' : 'none';
  if (!isNp) selectedNpBranchId = null;
  renderNpBranchChips();

  if (isPickup) {
    if (noteLabel) noteLabel.textContent = 'Что забираем / комментарий (на завтра)';
    if (noteInput) noteInput.placeholder = 'Например: 2 инсталляции Geberit + сифоны, забрать в машину на завтра';
    if (whLabel) whLabel.textContent = 'С какого склада забрать товар на завтра?';
  } else if (isNp) {
    if (noteLabel) noteLabel.textContent = 'Что отправляем / комментарий';
    if (noteInput) noteInput.placeholder = 'Например: 2 коробки, документы, ФИО получателя';
    if (whLabel) whLabel.textContent = 'С каких складов забрать товар для отправки?';
  } else {
    if (noteLabel) noteLabel.textContent = 'Комментарий / № заказа / сумма';
    if (noteInput) noteInput.placeholder = 'Заказ №4521, сумма 4200 грн, этаж, код';
    if (whLabel) whLabel.textContent = 'С каких складов нужно собрать товар?';
  }
  if (submitBtn) submitBtn.textContent = SUBMIT_LABELS[mode] || SUBMIT_LABELS.delivery;

  haptic('select');
}

/** Список отделений Новой почты (склады с галочкой «Отделение Новой почты»). */
export function renderNpBranchChips() {
  const box = document.getElementById('np-branch-chips');
  const hint = document.getElementById('np-branch-hint');
  if (!box) return;

  const branches = state.warehouses.filter(w => w.is_np === true);
  if (branches.length === 0) {
    box.innerHTML = '<div style="font-size:12px; color:#6b7280;">Отделений НП пока нет. Добавь их во вкладке «🏭 Склады» с галочкой «Отделение Новой почты».</div>';
    if (hint) hint.textContent = '';
    return;
  }

  box.innerHTML = branches.map(w => {
    const id = Number(w.id);
    const on = selectedNpBranchId === id;
    const cargo = w.is_np_cargo === true;
    return `<button type="button" class="wh-chip ${on ? 'selected' : ''}" onclick="window.pickNpBranch(${id})">${on ? '✅' : '📮'} ${esc(w.name)}${cargo ? ' 🛋️' : ''}</button>`;
  }).join('');

  if (hint) {
    hint.textContent = selectedNpBranchId
      ? 'Размер посылки определяется отделением: 🛋️ — крупногабарит, без значка — мелкий.'
      : 'Выбери одно отделение. 🛋️ — крупногабаритное, без значка — мелкое.';
  }
}

export function pickNpBranch(whId) {
  const id = Number(whId);
  selectedNpBranchId = selectedNpBranchId === id ? null : id;
  renderNpBranchChips();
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

  // Отделения Новой почты не являются складами, с которых забирают товар
  const candidates = state.warehouses.filter(w => w.is_np !== true);
  const filtered = candidates.filter(w =>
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
  const mode = state.currentTaskMode || 'delivery';
  const isPickup = mode === 'pickup';
  const isNp = mode === 'np';
  const isWarehouseMode = isPickup || isNp;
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
  let npBranch = null;

  if (isWarehouseMode) {
    if (whIds.length === 0) {
      alert(isNp
        ? 'Выбери склады, с которых нужно забрать товар для отправки.'
        : 'Выбери хотя бы один склад, с которого нужно забрать товар на завтра.');
      return;
    }
    const whNames = whIds.map(id => state.warehouses.find(w => Number(w.id) === Number(id)).name);
    address = `📦 Забор со склада: ${whNames.join(', ')}`;
    const firstWh = state.warehouses.find(w => Number(w.id) === Number(whIds[0]));
    lat = firstWh.lat;
    lng = firstWh.lng;

    if (isNp) {
      npBranch = state.warehouses.find(w => Number(w.id) === Number(selectedNpBranchId) && w.is_np === true) || null;
      if (!npBranch) {
        alert('Выбери отделение Новой почты, куда отправляем.');
        return;
      }
    }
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

  const npSend = isNp;
  const npBranchId = npBranch ? Number(npBranch.id) : null;
  const npSize = npBranch && npBranch.is_np_cargo === true ? 'large' : 'small';
  let defaultNote = null;
  if (isPickup) defaultNote = 'Забрать на завтра';
  if (isNp) defaultNote = `Отправка НП: ${npBranch.name}`;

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
        note: note || defaultNote,
        lat,
        lng,
        warehouse_ids: whIds,
        status: 'new',
        manager_id: selectedManagerId ? Number(selectedManagerId) : null,
        np_send: npSend,
        np_size: npSize,
        np_branch_id: npBranchId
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
    selectedNpBranchId = null;
    renderNpBranchChips();

    haptic('success');
  } catch (err) {
    alert('Ошибка добавления задачи: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = SUBMIT_LABELS[mode] || SUBMIT_LABELS.delivery;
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
    listEl.innerHTML = '<div class="empty-state">Задач на сегодня пока нет.<br>Добавь доставку клиенту, забор со склада или отправку НП.</div>';
    return;
  }

  listEl.innerHTML = state.orders.map((o, idx) => {
    const isPickup = isPickupOnlyTask(o);
    const isNpSend = isPickup && o.np_send === true;
    const branch = (isNpSend && o.np_branch_id)
      ? state.warehouses.find(w => Number(w.id) === Number(o.np_branch_id))
      : null;
    const whNames = (o.warehouse_ids || [])
      .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
      .filter(Boolean);
    const isDone = o.status === 'delivered';
    const phone = normalizeUaPhone(o.client_phone);
    const mgrName = getManagerDisplayName(o.manager_id);

    let kindBadge;
    if (isNpSend) kindBadge = '<span style="background:#fee2e2; color:#b91c1c; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px;">📮 Отправка НП</span>';
    else if (isPickup) kindBadge = '<span style="background:#fef3c7; color:#b45309; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px;">📦 Забор на завтра</span>';
    else kindBadge = '<span style="background:#ecfdf5; color:#047857; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px;">🏠 Доставка</span>';

    const npSizeBadge = isNpSend
      ? `<span style="background:#fff7ed; color:#9a3412; font-size:11px; font-weight:600; padding:2px 7px; border-radius:6px;">${o.np_size === 'large' ? '🛋️ крупногабарит' : '📦 мелкий'}</span>`
      : '';

    const badges = [
      kindBadge,
      npSizeBadge,
      mgrName
        ? `<span style="background:#eff6ff; color:#1d4ed8; font-size:11px; font-weight:600; padding:2px 7px; border-radius:6px;">💼 ${esc(mgrName)}</span>`
        : ''
    ].join(' ');

    // Для забора главное — склад и что забираем. Для доставки — адрес клиента.
    let title;
    if (isNpSend) title = `🏭 ${whNames.join(', ') || 'Склад'} → 📮 ${branch ? branch.name : 'Новая почта'}`;
    else if (isPickup) title = `🏭 ${whNames.join(', ') || 'Склад'}`;
    else title = o.address || '';

    const note = o.note
      ? `<div style="font-size:13px; margin-top:6px; line-height:1.35;">📝 ${esc(o.note)}</div>`
      : '';

    const whLine = (!isPickup && whNames.length > 0)
      ? `<div style="font-size:11px; color:#6b7280; margin-top:4px;">🏭 Склады: ${esc(whNames.join(', '))}</div>`
      : '';

    const secondary = [
      (!isPickup && phone) ? `<button type="button" class="wh-btn wh-btn-nav" style="padding:6px 10px; font-size:12px;" onclick="(function(){try{navigator.clipboard.writeText('${esc(phone)}')}catch(e){} alert('Номер скопирован: ${esc(phone)}\\nОткрой звонилку и вставь номер.');})()">📞 Скопировать номер</button>` : '',
      (!isPickup && phone) ? `<button type="button" class="wh-btn wh-btn-map" style="padding:6px 10px; font-size:12px;" data-act="openChat" data-phone="${esc(phone)}">✈️ Чат</button>` : '',
      !isPickup ? `<button type="button" class="wh-btn wh-btn-edit" style="padding:6px 10px; font-size:12px;" data-act="openReq" data-phone="${esc(phone)}">💳 Реквизиты</button>` : '',
      canRoute ? `<button type="button" class="wh-btn wh-btn-edit" style="padding:6px 10px; font-size:12px;" onclick="window.editOrder(${Number(o.id)})">✏️ Изменить</button>` : '',
      `<button type="button" class="wh-btn wh-btn-del" style="padding:6px 9px; font-size:13px; margin-left:auto;" data-act="deleteOrder" data-id="${Number(o.id)}">🗑️</button>`
    ].join('');

    return `
      <div class="order-card ${isDone ? 'done' : ''}" style="border:1px solid rgba(128,128,128,0.2); border-radius:12px; padding:10px; margin-bottom:8px; ${isDone ? 'opacity:0.55;' : ''}">
        <div style="display:flex; gap:10px; align-items:flex-start;">
          <div class="order-num">${idx + 1}</div>
          <div style="flex:1; min-width:0;">
            <div style="font-size:15px; font-weight:700; line-height:1.3; word-break:break-word;">${esc(title)}</div>
            <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:5px;">${badges}</div>
            ${note}
            ${whLine}
          </div>
        </div>
        <div style="margin-top:10px;">
          <button type="button" class="wh-btn ${isDone ? 'wh-btn-edit' : 'wh-btn-map'}" style="width:100%; padding:8px; font-size:14px;" data-act="toggleOrder" data-id="${Number(o.id)}" data-next="${isDone ? '0' : '1'}">${isDone ? '↩️ Вернуть в работу' : '✅ Выполнено'}</button>
          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:6px;">${secondary}</div>
        </div>
      </div>`;
  }).join('');
}

// ---------- Окно редактирования задачи ----------

let editDraft = null; // { id, isPickup, whIds: Set<number> }

function setEditStatus(text, color = '#6b7280') {
  const el = document.getElementById('edit-ord-status');
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

function renderEditWarehouseChips() {
  const box = document.getElementById('edit-ord-wh-chips');
  if (!box || !editDraft) return;
  if (state.warehouses.length === 0) {
    box.innerHTML = '<div style="font-size:12px; color:#6b7280;">Складов нет</div>';
    return;
  }
  box.innerHTML = state.warehouses.map(w => {
    const id = Number(w.id);
    const on = editDraft.whIds.has(id);
    return `<button type="button" class="wh-chip ${on ? 'selected' : ''}" onclick="window.toggleEditOrderWh(${id})">${on ? '✅' : '🏭'} ${esc(w.name)}</button>`;
  }).join('');
}

export function toggleEditOrderWh(whId) {
  if (!editDraft) return;
  const id = Number(whId);
  if (editDraft.whIds.has(id)) editDraft.whIds.delete(id);
  else editDraft.whIds.add(id);
  renderEditWarehouseChips();
}

export function openEditOrder(orderId) {
  if (!canManageRoute()) return;
  const order = state.orders.find(o => Number(o.id) === Number(orderId));
  if (!order) return;

  const isPickup = isPickupOnlyTask(order);
  editDraft = {
    id: Number(order.id),
    isPickup,
    whIds: new Set((order.warehouse_ids || []).map(Number))
  };

  document.getElementById('edit-ord-title').textContent = isPickup ? '✏️ Забор на завтра' : '✏️ Доставка';
  document.getElementById('edit-ord-address-group').style.display = isPickup ? 'none' : 'block';
  document.getElementById('edit-ord-address').value = order.address || '';
  document.getElementById('edit-ord-coords').value = isValidLatLng(order.lat, order.lng)
    ? `${order.lat}, ${order.lng}`
    : '';
  document.getElementById('edit-ord-phone').value = order.client_phone || '';
  document.getElementById('edit-ord-note').value = order.note || '';
  setEditStatus('');

  const mgrGroup = document.getElementById('edit-ord-manager-group');
  const mgrSel = document.getElementById('edit-ord-manager');
  if (mgrGroup) mgrGroup.style.display = canPickManager() ? 'block' : 'none';
  if (mgrSel && canPickManager()) {
    const managers = state.appUsers.filter(u => u.is_active !== false);
    mgrSel.innerHTML = managers.map(m =>
      `<option value="${esc(m.telegram_id)}">${esc(m.full_name)}</option>`
    ).join('');
    if (order.manager_id) mgrSel.value = String(order.manager_id);
  }

  renderEditWarehouseChips();
  document.getElementById('edit-order-modal').style.display = 'flex';
}

export function closeEditOrder() {
  const modal = document.getElementById('edit-order-modal');
  if (modal) modal.style.display = 'none';
  editDraft = null;
}

/** Ищет адрес в Google и подставляет координаты в поле. */
export function findEditOrderAddress() {
  const text = document.getElementById('edit-ord-address').value.trim();
  if (text.length < 3) {
    setEditStatus('Введи минимум 3 буквы адреса', '#dc2626');
    return;
  }
  if (!state.geocoder) {
    setEditStatus('Карта ещё не загрузилась, попробуй через секунду', '#d97706');
    return;
  }

  setEditStatus('Ищу адрес...');
  const lower = text.toLowerCase();
  const hasCity = ['київ', 'киев', 'ірпінь', 'ирпень', 'буча', 'бровари', 'вишневе', 'бориспіль',
    'софіївська', 'петропавлівська', 'гатне', 'боярка'].some(c => lower.includes(c));
  const query = hasCity ? text : `Київ, ${text}`;

  const kyivBounds = new google.maps.LatLngBounds(
    new google.maps.LatLng(50.25, 30.20),
    new google.maps.LatLng(50.65, 30.85)
  );

  state.geocoder.geocode({
    address: query,
    bounds: kyivBounds,
    componentRestrictions: { country: 'UA' },
    language: 'uk'
  }, (results, status) => {
    if (status === 'OK' && results && results.length > 0) {
      const r = results[0];
      const lat = r.geometry.location.lat();
      const lng = r.geometry.location.lng();
      document.getElementById('edit-ord-coords').value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      document.getElementById('edit-ord-address').value = r.formatted_address.replace(/,\s*(Україна|Ukraine)$/i, '');
      setEditStatus('✅ Координаты найдены. Проверь адрес и нажми «Сохранить».', '#059669');
    } else {
      setEditStatus('⚠️ Не найдено. Укажи координаты вручную в формате «широта, долгота».', '#d97706');
    }
  });
}

export async function saveEditOrder() {
  if (!editDraft) return;
  const id = editDraft.id;
  const order = state.orders.find(o => Number(o.id) === id);
  if (!order) {
    closeEditOrder();
    return;
  }

  const note = document.getElementById('edit-ord-note').value.trim() || null;
  const whIds = [...editDraft.whIds];
  const patch = { note, warehouse_ids: whIds };

  if (canPickManager()) {
    const mgr = document.getElementById('edit-ord-manager')?.value;
    if (mgr) patch.manager_id = Number(mgr);
  }

  if (editDraft.isPickup) {
    if (whIds.length === 0) {
      alert('Выбери хотя бы один склад.');
      return;
    }
    const whs = whIds
      .map(wid => state.warehouses.find(w => Number(w.id) === wid))
      .filter(Boolean);
    if (whs.length === 0) {
      alert('Выбранные склады не найдены в базе.');
      return;
    }
    patch.address = `📦 Забор со склада: ${whs.map(w => w.name).join(', ')}`;
    patch.lat = whs[0].lat;
    patch.lng = whs[0].lng;
  } else {
    const address = document.getElementById('edit-ord-address').value.trim();
    if (!address) {
      alert('Адрес не может быть пустым.');
      return;
    }
    const parts = document.getElementById('edit-ord-coords').value
      .split(',')
      .map(s => toNumber(s.trim()));
    if (parts.length !== 2 || !isValidLatLng(parts[0], parts[1])) {
      alert('Координаты неверные. Нажми «🔍 Найти» или укажи в формате «широта, долгота».');
      return;
    }
    const phoneRaw = document.getElementById('edit-ord-phone').value.trim();
    let phone = null;
    if (phoneRaw) {
      phone = normalizeUaPhone(phoneRaw);
      if (!phone) {
        alert('Телефон некорректен. Пример: +380501234567');
        return;
      }
    }
    patch.address = address;
    patch.lat = parts[0];
    patch.lng = parts[1];
    patch.client_phone = phone;
  }

  try {
    await sbRest(`orders?id=eq.${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
    Object.assign(order, patch);
    closeEditOrder();
    renderOrdersList();
    haptic('success');

    const inRoute = state.builtRouteSteps.some(st =>
      Number(st.orderId) === id || (st.orderIds || []).map(Number).includes(id)
    );
    if (inRoute) {
      alert('Задача изменена. Нажми «Пересчитать маршрут», чтобы маршрут показал новые данные.');
    }
  } catch (err) {
    alert('Ошибка сохранения задачи: ' + err.message);
  }
}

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

// Функции, которые вызываются из onclick в HTML
window.editOrder = openEditOrder;
window.closeEditOrder = closeEditOrder;
window.findEditOrderAddress = findEditOrderAddress;
window.saveEditOrder = saveEditOrder;
window.toggleEditOrderWh = toggleEditOrderWh;
window.pickNpBranch = pickNpBranch;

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
