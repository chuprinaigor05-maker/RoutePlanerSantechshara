import { state, sbRest, haptic, canManageWarehouses } from './state.js';
import { esc, toNumber } from './utils.js';
import { populateOrderManagerSelect } from './ui-orders.js';

const ROLE_OPTIONS = [
  ['admin', '👑 Админ'],
  ['driver', '🚚 Водитель'],
  ['manager', '💼 Менеджер']
];

export async function loadUsersList() {
  const users = await sbRest('app_users?select=*&order=created_at.asc');
  state.appUsers = users || [];
  populateOrderManagerSelect();

  const listEl = document.getElementById('admin-users-list');
  if (!listEl) return;

  listEl.innerHTML = state.appUsers.map(u => `
    <div class="user-item">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <div>
          <div style="font-weight:600; font-size:14px;">${esc(u.full_name)}</div>
          <div style="font-size:11px; color:#6b7280;">ID: ${esc(u.telegram_id)} ${u.username ? `(@${esc(u.username)})` : ''}</div>
        </div>
        <select style="width:auto; padding:5px 8px; font-size:12px;" data-change="role" data-id="${Number(u.telegram_id)}">
          ${ROLE_OPTIONS.map(([value, label]) =>
            `<option value="${value}" ${u.role === value ? 'selected' : ''}>${label}</option>`
          ).join('')}
        </select>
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
    <div style="padding:8px 10px; border:1px solid rgba(128,128,128,0.2); border-radius:10px; margin-bottom:8px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <b style="font-size:13px;">💳 ${esc(r.fop_name)}</b>
        <button type="button" class="wh-btn wh-btn-del" style="padding:3px 7px;" data-act="delReq" data-id="${Number(r.id)}">🗑️</button>
      </div>
      <pre style="margin:6px 0 0; font-family:inherit; font-size:11px; color:#4b5563; white-space:pre-wrap;">${esc(r.details)}</pre>
    </div>`).join('');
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
