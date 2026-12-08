<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Маршрутизатор доставок v3.2</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script>window.initGoogleMap = window.initGoogleMap || function() {};</script>
  <link rel="stylesheet" href="./css/style.css">
</head>
<body>

  <div class="header">
    <h1>🚚 Маршрутизатор v3.2</h1>
    <div class="header-badges">
      <span class="badge badge-amber" id="db-status-badge">Загрузка...</span>
      <span class="badge badge-blue" id="orders-count">Задач: 0</span>
    </div>
  </div>

  <!-- ЭКРАН 1: ЗАКАЗЫ И МАРШРУТ -->
  <div class="screen active" id="screen-orders">
    <div class="scroll-area" id="orders-scroll">

      <!-- Панель фиксации геопозиции по действиям водителя (без фонового эфира) -->
      <div class="gps-bar" id="gps-broadcast-bar" style="display:none;">
        <div>
          <div style="font-size:13px; font-weight:700;">📍 Позиция водителя</div>
          <div style="font-size:11px; color:#6b7280;" id="gps-status-text">Обновляется при входе, навигаторе и отметке шага</div>
        </div>
        <button type="button" class="wh-btn wh-btn-edit" id="auto-loc-btn" onclick="window.toggleAutoLocation()" style="display:none;">🔄 Авто</button>
        <button type="button" class="wh-btn wh-btn-map" id="gps-toggle-btn" onclick="window.pingDriverLocation()">📍 Обновить</button>
      </div>

      <!-- Настройка радиуса поиска попутных складов (для водителя / админа) -->
      <div class="card" id="driver-radius-card" style="display:none; padding:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <span style="font-size:13px; font-weight:700;">🎯 Радиус складов по пути</span>
          <span style="font-size:12px; font-weight:700; color:#2563eb;" id="driver-radius-value">10 км</span>
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
          <button type="button" class="wh-btn wh-btn-edit" id="rad-preset-3" onclick="window.setDriverRadiusPreset(3)">3 км</button>
          <button type="button" class="wh-btn wh-btn-edit" id="rad-preset-5" onclick="window.setDriverRadiusPreset(5)">5 км</button>
          <button type="button" class="wh-btn wh-btn-map" id="rad-preset-10" onclick="window.setDriverRadiusPreset(10)">10 км</button>
          <button type="button" class="wh-btn wh-btn-edit" id="rad-preset-15" onclick="window.setDriverRadiusPreset(15)">15 км</button>
          <button type="button" class="wh-btn wh-btn-edit" id="rad-preset-20" onclick="window.setDriverRadiusPreset(20)">20 км</button>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <input type="number" id="driver-radius-custom" min="1" max="100" step="0.5" placeholder="Свой радиус, км" style="padding:7px 10px; font-size:13px; flex:1;" onkeydown="if(event.key==='Enter') window.applyCustomDriverRadius()">
          <button type="button" class="btn btn-secondary" style="width:auto; padding:7px 12px; font-size:12px; white-space:nowrap;" onclick="window.applyCustomDriverRadius()">Применить</button>
        </div>
        <div style="font-size:11px; color:#6b7280; margin-top:6px;">Меньше радиус — при высокой загрузке; больше — когда есть свободное окно.</div>
      </div>

      <!-- Форма добавления заказа или забора со склада (сворачивается по нажатию на заголовок) -->
      <div class="card">
        <div onclick="window.toggleOrderForm()" style="display:flex; justify-content:space-between; align-items:center; cursor:pointer; margin-bottom:10px;">
          <span style="font-size:15px; font-weight:700;">➕ Добавить в план на сегодня</span>
          <span id="order-form-arrow" style="font-size:12px;">▼</span>
        </div>

        <div id="order-form-body" style="display:none;">

        <!-- Переключатель режима: Доставка клиенту / Забор со склада на завтра -->
        <div style="display:flex; gap:6px; margin-bottom:12px;">
          <button type="button" id="mode-delivery-btn" class="btn btn-primary" style="padding:8px; font-size:12px;" onclick="window.setTaskMode('delivery')">🏠 Доставка клиенту</button>
          <button type="button" id="mode-pickup-btn" class="btn btn-outline" style="padding:8px; font-size:12px;" onclick="window.setTaskMode('pickup')">🏭 Забор со склада (на завтра)</button>
        </div>

        <div class="input-group">
          <label>💼 Менеджер заказа</label>
          <select id="ord-manager-select"></select>
        </div>

        <div class="input-group" id="client-address-group">
          <label>Адрес клиента (Киев или область)</label>
          <div class="coords-row">
            <input type="text" id="ord-address" autocomplete="off" placeholder="Начни вводить улицу: Старо..., Воло..., Героїв..." oninput="window.handleSafeAddressInput(this.value)" onkeydown="if(event.key==='Enter') window.geocodeClientAddress()">
            <button type="button" class="btn btn-secondary" style="width:auto; padding:10px 10px; white-space:nowrap;" onclick="window.geocodeClientAddress()" id="geo-btn">🔍 Найти</button>
            <button type="button" class="btn btn-secondary" style="width:auto; padding:10px 10px;" onclick="window.startPickMode('order')">📍</button>
          </div>
          <div class="geo-suggestions" id="geo-suggestions"></div>
          <div id="ord-coords-status" style="font-size:11px; color:#6b7280; margin-top:4px;">Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)</div>
          <input type="hidden" id="ord-lat" value="">
          <input type="hidden" id="ord-lng" value="">
        </div>

        <div class="input-group" id="client-phone-group">
          <label>Телефон клиента (для чата в Telegram)</label>
          <input type="tel" id="ord-phone" placeholder="067 123 45 67 или +380...">
        </div>

        <div class="input-group">
          <label id="ord-note-label">Комментарий / № заказа / сумма</label>
          <input type="text" id="ord-note" placeholder="Заказ №4521, сумма 4200 грн, этаж, код">
        </div>

        <div class="input-group">
          <label id="ord-wh-label">С каких складов нужно собрать товар?</label>
          <input type="text" id="ord-wh-filter" placeholder="Быстрый фильтр складов..." style="margin-bottom:6px; padding:7px 10px; font-size:13px;" oninput="window.renderOrderWarehouseChips()">
          <div class="wh-selector-grid" id="ord-wh-chips"></div>
        </div>

        <!-- Только для забора со склада: отправка через Новую почту -->
        <div class="input-group" id="np-send-group" style="display:none;">
          <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ord-np-send" style="width:auto;" onchange="window.toggleNpSizeGroup()"> 📮 Для отправки Новой почтой</label>
          <div id="np-size-group" style="display:none; margin-top:8px;">
            <label>Размер посылки</label>
            <select id="ord-np-size">
              <option value="small">📦 Мелкий товар</option>
              <option value="large">🛋️ Крупногабарит</option>
            </select>
          </div>
        </div>

        <button type="button" class="btn btn-primary" id="add-order-submit-btn" onclick="window.addOrder()">Добавить заказ в базу</button>

        </div>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
        <span class="section-title" style="margin:0;">📋 Задачи на сегодня (<span id="ord-list-count">0</span>)</span>
        <button type="button" class="wh-btn wh-btn-del" onclick="window.clearAllOrders()" id="clear-orders-btn" style="display:none;">Очистить всё</button>
      </div>
      <div id="orders-list"></div>

      <div id="build-route-block" style="display:none; margin-top:12px;">
        <div class="card" style="padding:12px;">
          <div class="input-group" style="margin-bottom:8px;">
            <label>Точка старта (откуда выезжаешь)</label>
            <select id="start-point-select"></select>
          </div>
          <div class="input-group" style="margin-bottom:10px;">
            <label>Конечная остановка (куда вернуться в конце смены)</label>
            <select id="end-point-select">
              <option value="none">🏁 Закончить на последней точке</option>
              <option value="home">🏠 Дом (Оболонь • 50.5015, 30.4948)</option>
              <option value="office">🏢 Офис (50.4738, 30.5880)</option>
            </select>
          </div>
          <button type="button" class="btn btn-success" onclick="window.buildOptimalRoute()" id="build-btn">🚀 Построить оптимальный маршрут</button>
        </div>
      </div>

      <div id="route-result-container" style="display:none; margin-top:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <span class="section-title" style="margin:0;">🧭 Активный маршрут (<span id="route-stats-inline"></span>)</span>
          <button type="button" class="wh-btn wh-btn-map" onclick="window.switchTab('map')">На карту 🗺️</button>
        </div>
        <div id="route-steps-list"></div>
        <div id="gmaps-links-container" style="margin-top:10px; display:flex; flex-direction:column; gap:8px;"></div>
      </div>

    </div>
  </div>

  <!-- ЭКРАН 2: GOOGLE КАРТА -->
  <div class="screen" id="screen-map">
    <div class="pick-banner" id="pick-banner">
      <span id="pick-banner-text">📍 Кликни на точку на карте</span>
      <button type="button" class="pick-cancel" onclick="window.cancelPickMode()">Отмена</button>
    </div>

    <div class="map-top-controls" id="map-controls">
      <button type="button" class="map-pill-btn" id="auto-loc-map-btn" onclick="window.toggleAutoLocation()" style="display:none;">🔄 Авто</button>
      <button type="button" class="map-pill-btn" id="maptype-btn" onclick="window.toggleMapType()">🛰️ Спутник</button>
    </div>

    <div id="map"></div>

    <div class="route-summary-bar" id="route-summary-bar">
      <div>
        <div style="font-weight:700;" id="map-route-stats">Маршрут построен</div>
        <div style="font-size:11px; color:#6b7280;">Синие — склады, Зеленые — клиенты, 🏁 — финиш</div>
      </div>
      <button type="button" class="wh-btn wh-btn-nav" onclick="window.switchTab('orders')">К списку 📋</button>
    </div>
  </div>

  <!-- ЭКРАН 3: ОБЩАЯ БАЗА СКЛАДОВ -->
  <div class="screen" id="screen-warehouses">
    <div class="scroll-area" id="warehouses-scroll">
      <div class="search-box">
        <input type="text" id="wh-search" placeholder="🔍 Поиск склада, пароля или телефона..." oninput="window.renderWarehousesList()">
      </div>

      <div class="card">
        <div class="card-header-toggle" onclick="window.toggleAddForm()">
          <span id="form-title">➕ Добавить новый склад</span>
          <span id="form-arrow">▼</span>
        </div>
        <div class="form-body" id="add-form-body">
          <input type="hidden" id="wh-edit-id" value="">
          <div class="input-group">
            <label>Название склада</label>
            <input type="text" id="wh-name" placeholder="Название склада">
          </div>
          <div class="input-group">
            <label>Телефон кладовщика</label>
            <input type="tel" id="wh-phone" placeholder="+380671234567">
          </div>
          <div class="input-group">
            <label>Координаты ворот (Широта, Долгота)</label>
            <div class="coords-row">
              <input type="text" id="wh-coords" placeholder="50.4501, 30.5234">
              <button type="button" class="btn btn-secondary" style="width: auto; white-space: nowrap; padding: 10px 12px;" onclick="window.startPickMode('warehouse')">📍 На карте</button>
            </div>
          </div>
          <div class="input-group">
            <label>Примечание / пароль на охране / ворота</label>
            <input type="text" id="wh-note" placeholder="Пароль на КПП, график, ворота...">
          </div>
          <div class="input-group">
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="wh-is-np" style="width:auto;"> 📮 Отделение Новой почты</label>
          </div>
          <div class="input-group">
            <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="wh-is-np-cargo" style="width:auto;"> 🛋️ Крупногабаритное отделение (без галочки — мелкое)</label>
          </div>
          <div class="form-actions">
            <button type="button" class="btn btn-primary" id="save-wh-btn" onclick="window.saveWarehouse()">Сохранить в облако</button>
            <button type="button" class="btn btn-outline" id="cancel-edit-btn" style="display:none; width:auto; padding:0 14px;" onclick="window.resetWhForm()">Отмена</button>
          </div>
        </div>
      </div>

      <div id="warehouses-list"></div>
    </div>
  </div>

  <!-- ЭКРАН 4: ПАНЕЛЬ АДМИНИСТРАТОРА И РЕКВИЗИТЫ ФОП -->
  <div class="screen" id="screen-admin">
    <div class="scroll-area">
      <div class="card">
        <div style="font-size:15px; font-weight:700; margin-bottom:8px;">💳 Реквизиты ФОП для оплаты</div>
        <div class="input-group">
          <label>Название ФОП (для быстрого выбора)</label>
          <input type="text" id="req-fop-name" placeholder="Например: ФОП Чуприна І.І. (Приват)">
        </div>
        <div class="input-group">
          <label>Полный текст реквизитов (IBAN, ЄДРПОУ, назначение)</label>
          <textarea id="req-fop-details" rows="4" style="width:100%; padding:10px; border-radius:10px; border:1px solid #d1d5db; font-family:inherit; font-size:13px; box-sizing:border-box;" placeholder="ФОП Чуприна Ігор Іванович&#10;ЄДРПОУ: 1234567890&#10;IBAN: UA00305299000002600...&#10;Призначення: Оплата за сантехніку"></textarea>
        </div>
        <button type="button" class="btn btn-primary" onclick="window.addRequisite()">➕ Сохранить реквизиты ФОП</button>
        <div id="admin-requisites-list" style="margin-top:12px;"></div>
      </div>

      <div class="card">
        <div style="font-size:15px; font-weight:700; margin-bottom:8px;">📡 Живой мониторинг машин</div>
        <div id="admin-live-drivers"></div>
      </div>

      <div class="card">
        <div style="font-size:15px; font-weight:700; margin-bottom:8px;">👥 Выдать доступ менеджеру / водителю</div>
        <div class="input-group">
          <label>Telegram ID сотрудника (можно узнать через @userinfobot)</label>
          <input type="number" id="admin-new-tgid" placeholder="Например: 123456789">
        </div>
        <div class="input-group">
          <label>Имя сотрудника</label>
          <input type="text" id="admin-new-name" placeholder="Менеджер Олена">
        </div>
        <div class="input-group">
          <label>Роль в системе</label>
          <select id="admin-new-role">
            <option value="manager">💼 Менеджер (добавление заказов и просмотр карты)</option>
            <option value="driver">🚚 Водитель (маршруты и трансляция GPS)</option>
            <option value="admin">👑 Администратор (полный доступ)</option>
          </select>
        </div>
        <button type="button" class="btn btn-primary" onclick="window.addUserManually()">Сохранить сотрудника</button>
      </div>

      <div class="section-title">📋 Зарегистрированные пользователи</div>
      <div id="admin-users-list"></div>
    </div>
  </div>

  <!-- МОДАЛЬНОЕ ОКНО ВЫБОРА РЕКВИЗИТОВ ФОП -->
  <div id="req-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:9999; align-items:flex-end; justify-content:center;">
    <div style="background:var(--tg-theme-bg-color, #ffffff); color:var(--tg-theme-text-color, #111827); width:100%; max-width:500px; border-radius:18px 18px 0 0; padding:16px; max-height:80vh; overflow-y:auto; box-shadow:0 -4px 20px rgba(0,0,0,0.2);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <div style="font-size:16px; font-weight:700;">💳 Выбери ФОП для отправки</div>
        <button type="button" class="wh-btn wh-btn-del" onclick="window.closeRequisitesModal()">✕ Закрыть</button>
      </div>
      <div id="req-modal-hint" style="font-size:12px; color:#6b7280; margin-bottom:10px;">Нажми на нужный ФОП — реквизиты скопируются, и откроется чат с клиентом.</div>
      <div id="req-modal-list"></div>
    </div>
  </div>

  <!-- МОДАЛЬНОЕ ОКНО РЕДАКТИРОВАНИЯ ЗАДАЧИ -->
  <div id="edit-order-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:9999; align-items:flex-end; justify-content:center;">
    <div style="background:var(--tg-theme-bg-color, #ffffff); color:var(--tg-theme-text-color, #111827); width:100%; max-width:500px; border-radius:18px 18px 0 0; padding:16px; max-height:90vh; overflow-y:auto; box-shadow:0 -4px 20px rgba(0,0,0,0.2);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <div style="font-size:16px; font-weight:700;" id="edit-ord-title">✏️ Доставка</div>
        <button type="button" class="wh-btn wh-btn-del" onclick="window.closeEditOrder()">✕ Закрыть</button>
      </div>

      <div class="input-group" id="edit-ord-address-group">
        <label>Адрес клиента</label>
        <div class="coords-row">
          <input type="text" id="edit-ord-address" autocomplete="off" placeholder="Улица, дом, город">
          <button type="button" class="btn btn-secondary" style="width:auto; padding:10px 10px; white-space:nowrap;" onclick="window.findEditOrderAddress()">🔍 Найти</button>
        </div>
        <input type="text" id="edit-ord-coords" placeholder="Координаты: широта, долгота" style="margin-top:6px;">
      </div>

      <div class="input-group">
        <label>Телефон клиента</label>
        <input type="tel" id="edit-ord-phone" placeholder="+380...">
      </div>

      <div class="input-group">
        <label>Комментарий</label>
        <input type="text" id="edit-ord-note" placeholder="Комментарий">
      </div>

      <div class="input-group" id="edit-ord-manager-group">
        <label>💼 Менеджер</label>
        <select id="edit-ord-manager"></select>
      </div>

      <div class="input-group">
        <label>Склады</label>
        <div class="wh-selector-grid" id="edit-ord-wh-chips"></div>
      </div>

      <div id="edit-ord-status" style="font-size:11px; color:#6b7280; margin-bottom:8px;"></div>
      <button type="button" class="btn btn-primary" onclick="window.saveEditOrder()">💾 Сохранить</button>
    </div>
  </div>

  <!-- НИЖНЯЯ ПАНЕЛЬ НАВИГАЦИИ -->
  <div class="tab-bar">
    <button type="button" class="tab-btn active" id="tab-orders" onclick="window.switchTab('orders')">
      <span class="tab-icon">📦</span>
      <span>Заказы</span>
    </button>
    <button type="button" class="tab-btn" id="tab-map" onclick="window.switchTab('map')">
      <span class="tab-icon">🗺️</span>
      <span>Карта</span>
    </button>
    <button type="button" class="tab-btn" id="tab-warehouses" onclick="window.switchTab('warehouses')">
      <span class="tab-icon">🏭</span>
      <span>Склады (<span id="wh-count-tab">0</span>)</span>
    </button>
    <button type="button" class="tab-btn" id="tab-admin" style="display:none;" onclick="window.switchTab('admin')">
      <span class="tab-icon">👑</span>
      <span>Админ</span>
    </button>
  </div>

  <script>
    // Сворачивание и раскрытие формы «Добавить в план на сегодня»
    window.toggleOrderForm = function () {
      const body = document.getElementById('order-form-body');
      const arrow = document.getElementById('order-form-arrow');
      const isOpen = body.style.display !== 'none';
      body.style.display = isOpen ? 'none' : 'block';
      arrow.textContent = isOpen ? '▼' : '▲';
    };
    window.openOrderForm = function () {
      document.getElementById('order-form-body').style.display = 'block';
      document.getElementById('order-form-arrow').textContent = '▲';
    };
  </script>
  <script type="module" src="./js/app.js?v=346"></script>
  <script async defer src="https://maps.googleapis.com/maps/api/js?key=AIzaSyDD7_sEBPN1Lc3m6uGGIecmgvWyT-Io4fg&language=ru&region=UA&callback=initGoogleMap"></script>
</body>
</html>
