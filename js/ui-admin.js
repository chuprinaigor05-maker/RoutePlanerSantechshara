import { state, sbRest, haptic, canManageWarehouses } from './state.js';
import { esc, toNumber } from './utils.js';
import { populateOrderManagerSelect, renderOrdersList } from './ui-orders.js';

const ROLE_OPTIONS = [
  ['admin', '👑 Админ'],
  ['driver', '🚚 Водитель'],
  ['manager', '💼 Менеджер']
];

const isAdminUser = (u) => u.role === 'admin' || u.is_admin === true;

export async function loadUsersList() {
  const users = await sbRest('app_users?select=*&order=created_at.asc');
  state.appUsers = users || [];
  populateOrderManagerSelect();
  // Заказы могли отрисоваться раньше списка сотрудников — тогда без имён менеджеров.
  if (state.ordersLoaded) renderOrdersList();

  const listEl = document.getElementById('admin-users-list');
  if (!listEl) return;

  listEl.innerHTML = state.appUsers.map(u => `
    <div class="user-item">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <div style="min-width:0;">
          <div style="font-weight:600; font-size:14px;">${esc(u.full_name)}</div>
          <div style="font-size:11px; color:#6b7280;">ID: ${esc(u.telegram_id)} ${u.username ? `(@${esc(u.username)})` : ''}</div>
        </div>
        <div style="display:flex; gap:6px; align-items:center; flex-shrink:0;">
          <select style="width:auto; padding:5px 8px; font-size:12px;" data-change="role" data-id="${Number(u.telegram_id)}">
            ${ROLE_OPTIONS.map(([value, label]) =>
              `<option value="${value}" ${u.role === value ? 'selected' : ''}>${label}</option>`
            ).join('')}
          </select>
          <button type="button" class="wh-btn wh-btn-edit" style="padding:3px 7px;" onclick="window.editUser(${Number(u.telegram_id)})">✏️</button>
          <button type="button" class="wh-btn wh-btn-del" style="padding:3px 7px;" onclick="window.deleteUser(${Number(u.telegram_id)})">🗑️</button>
        </div>
      </div>
    </div>`).join('');
}

export async function addUserManually() {
  if (!canManageWarehouses()) return;
  const tgId = toNumber(document.getElementById('admin-new-tgid').value.trim());
  const name = document.getElementById('admin-new-name').value.trim();
  const role = document.getElementById('admin-new-role').value;

  if (!tgId || !Number.isInteger(tgId) || !name) {
    alert('Укажи числовой Telegram ID и имя сотрудника.');
    return;
  }

  try {
    await sbRest('app_users?on_conflict=telegram_id', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ telegram_id: tgId, full_name: name, role }])
    });
    document.getElementById('admin-new-tgid').value = '';
    document.getElementById('admin-new-name').value = '';
    haptic('success');
    await loadUsersList();
  } catch (err) {
    alert('Ошибка добавления сотрудника: ' + err.message);
  }
}

export async function changeUserRole(tgId, newRole) {
  if (!canManageWarehouses()) return;
  const me = Number(state.currentUser?.telegram_id);

  // Защита от потери доступа: нельзя понизить последнего админа.
  if (newRole !== 'admin') {
    const admins = state.appUsers.filter(u => u.role === 'admin');
    const target = state.appUsers.find(u => Number(u.telegram_id) === Number(tgId));
    if (target?.role === 'admin' && admins.length <= 1) {
      alert('Нельзя понизить последнего администратора.');
      await loadUsersList();
      return;
    }
    if (Number(tgId) === me && !confirm('Ты понижаешь свою роль. Продолжить?')) {
      await loadUsersList();
      return;
    }
  }

  try {
    await sbRest(`app_users?telegram_id=eq.${Number(tgId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: newRole })
    });
    haptic('success');
  } catch (err) {
    alert('Ошибка смены роли: ' + err.message);
  }
  await loadUsersList();
}

/** Редактирование имени сотрудника. */
export async function editUser(tgId) {
  if (!canManageWarehouses()) return;
  const user = state.appUsers.find(u => Number(u.telegram_id) === Number(tgId));
  if (!user) return;

  const input = prompt('Новое имя сотрудника:', user.full_name || '');
  if (input === null) return;
  const name = input.trim();
  if (!name) {
    alert('Имя не может быть пустым.');
    return;
  }

  try {
    await sbRest(`app_users?telegram_id=eq.${Number(tgId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ full_name: name })
    });
    haptic('success');
    await loadUsersList();
  } catch (err) {
    alert('Ошибка сохранения имени: ' + err.message);
  }
}

/** Удаление сотрудника вместе с его строкой водителя (чтобы не висел старый маршрут). */
export async function deleteUser(tgId) {
  if (!canManageWarehouses()) return;
  const id = Number(tgId);
  const me = Number(state.currentUser?.telegram_id);
  const user = state.appUsers.find(u => Number(u.telegram_id) === id);
  if (!user) return;

  if (id === me) {
    alert('Нельзя удалить самого себя.');
    return;
  }
  if (isAdminUser(user)) {
    const otherAdmins = state.appUsers.filter(u => isAdminUser(u) && Number(u.telegram_id) !== id);
    if (otherAdmins.length === 0) {
      alert('Нельзя удалить последнего администратора.');
      return;
    }
  }
  if (!confirm(`Удалить сотрудника «${user.full_name}»? Он потеряет доступ к приложению.`)) return;

  try {
    await sbRest(`driver_locations?driver_id=eq.${id}`, { method: 'DELETE' });
    await sbRest(`app_users?telegram_id=eq.${id}`, { method: 'DELETE' });
    state.appUsers = state.appUsers.filter(u => Number(u.telegram_id) !== id);
    haptic('success');
    await loadUsersList();
  } catch (err) {
    alert('Ошибка удаления сотрудника: ' + err.message);
  }
}

// Делаем функции доступными из onclick в HTML
window.editUser = editUser;
window.deleteUser = deleteUser;

export async function loadRequisites() {
  try {
    const data = await sbRest('requisites?select=*&order=id.asc');
    state.requisites = data || [];
    renderAdminRequisites();
  } catch (e) {
    console.warn('Таблица requisites недоступна:', e);
  }
}

export function renderAdminRequisites() {
  const listEl = document.getElementById('admin-requisites-list');
  if (!listEl) return;
  if (state.requisites.length === 0) {
    listEl.innerHTML = '<div style="font-size:12px; color:#6b7280;">Пока не добавлено ни одного ФОП. Добавь первый выше.</div>';
    return;
  }
  listEl.innerHTML = state.requisites.map(r => `
    <details style="border:1px solid rgba(128,128,128,0.2); border-radius:10px; margin-bottom:8px; padding:8px 10px;">
      <summary style="cursor:pointer; font-size:13px; font-weight:700;">💳 ${esc(r.fop_name)}</summary>
      <pre style="margin:8px 0 8px; font-family:inherit; font-size:11px; color:#4b5563; white-space:pre-wrap;">${esc(r.details)}</pre>
      <button type="button" class="wh-btn wh-btn-del" style="padding:3px 7px;" data-act="delReq" data-id="${Number(r.id)}">🗑️ Удалить</button>
    </details>`).join('');
}

export async function addRequisite() {
  if (!canManageWarehouses()) return;
  const fopName = document.getElementById('req-fop-name').value.trim();
  const details = document.getElementById('req-fop-details').value.trim();

  if (!fopName || !details) {
    alert('Укажи название ФОП и текст реквизитов!');
    return;
  }

  try {
    await sbRest('requisites', {
      method: 'POST',
      body: JSON.stringify([{ fop_name: fopName, details }])
    });
    document.getElementById('req-fop-name').value = '';
    document.getElementById('req-fop-details').value = '';
    haptic('success');
    await loadRequisites();
  } catch (err) {
    alert('Ошибка сохранения реквизитов: ' + err.message);
  }
}

export async function deleteRequisite(id) {
  if (!canManageWarehouses()) return;
  if (!confirm('Удалить эти реквизиты ФОП?')) return;
  try {
    await sbRest(`requisites?id=eq.${Number(id)}`, { method: 'DELETE' });
    await loadRequisites();
  } catch (err) {
    alert('Ошибка удаления реквизитов: ' + err.message);
  }
}
