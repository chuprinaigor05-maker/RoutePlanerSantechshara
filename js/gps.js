import { CONFIG } from './config.js';
import { state, haptic } from './state.js';
import { esc, stripCountry, isValidLatLng } from './utils.js';

let safeGeoTimer = null;
let placesRequestSeq = 0; // отбрасываем ответы на устаревшие запросы

const setStatusHtml = (el, html) => { if (el) el.innerHTML = html; };
const statusColor = (color, text) => `<span style="color:${color};">${esc(text)}</span>`;

export function selectGeoCandidate(lat, lng, fullLabel) {
  if (!isValidLatLng(lat, lng)) return;
  document.getElementById('ord-lat').value = lat.toFixed(6);
  document.getElementById('ord-lng').value = lng.toFixed(6);
  document.getElementById('ord-address').value = stripCountry(fullLabel);
  document.getElementById('geo-suggestions').classList.remove('open');
  setStatusHtml(
    document.getElementById('ord-coords-status'),
    `<span style="color:#059669;font-weight:600;">✅ Google Maps: ${esc(lat.toFixed(5))}, ${esc(lng.toFixed(5))}</span>`
  );
  haptic('success');
}

export function handleSafeAddressInput(rawVal) {
  const sugBox = document.getElementById('geo-suggestions');
  const statusEl = document.getElementById('ord-coords-status');

  document.getElementById('ord-lat').value = '';
  document.getElementById('ord-lng').value = '';

  const text = (rawVal || '').trim();
  if (safeGeoTimer) clearTimeout(safeGeoTimer);
  placesRequestSeq++; // любой новый ввод делает предыдущие запросы неактуальными

  if (text.length < 3) {
    sugBox.classList.remove('open');
    sugBox.innerHTML = '';
    statusEl.textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
    return;
  }

  const coordMatch = text.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (coordMatch) {
    selectGeoCandidate(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]), text);
    return;
  }

  safeGeoTimer = setTimeout(async () => {
    const seq = placesRequestSeq;
    try {
      const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': CONFIG.GOOGLE_MAPS_KEY
        },
        body: JSON.stringify({
          input: text,
          includedRegionCodes: ['ua'],
          languageCode: 'uk',
          locationBias: { circle: { center: { latitude: 50.4501, longitude: 30.5234 }, radius: 40000.0 } }
        })
      });
      const data = await response.json();
      if (seq !== placesRequestSeq) return; // уже введён другой текст

      if (!response.ok || data.error) {
        sugBox.classList.remove('open');
        const errMsg = data.error ? data.error.message : `HTTP ${response.status}`;
        setStatusHtml(statusEl, statusColor('#dc2626', `⚠️ Places (New): ${errMsg}`));
        return;
      }

      const items = (data.suggestions || [])
        .map(s => s.placePrediction)
        .filter(Boolean)
        .map(p => {
          const fullText = p.text?.text || '';
          const mainText = p.structuredFormat?.mainText?.text || fullText;
          const secondaryText = stripCountry(p.structuredFormat?.secondaryText?.text || '');
          const lower = fullText.toLowerCase();
          const rank = lower.includes('київ,') || lower.includes('киев,') ? 0
            : (lower.includes('київська') || lower.includes('киевская') ? 1 : 2);
          return { placeId: p.placeId, fullText, mainText, secondaryText, rank };
        })
        .filter(item => item.placeId)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 6);

      if (items.length === 0) {
        sugBox.classList.remove('open');
        return;
      }

      sugBox.style.cssText = 'background:#1e293b !important; border:1px solid #334155 !important; border-radius:10px; overflow:hidden; margin-top:6px;';
      sugBox.innerHTML = items.map(item => `
        <div class="geo-sug-item" data-act="pickPlace" data-place-id="${esc(item.placeId)}" data-label="${esc(stripCountry(item.fullText))}" style="background:#1e293b !important; padding:10px 12px; border-bottom:1px solid #334155; cursor:pointer;">
          <div style="font-weight:600; font-size:14px; color:#ffffff !important;">${esc(item.mainText)}</div>
          ${item.secondaryText ? `<div style="font-size:12px; color:#cbd5e1 !important; margin-top:2px;">${esc(item.secondaryText)}</div>` : ''}
        </div>`).join('');
      sugBox.classList.add('open');
    } catch (err) {
      if (seq !== placesRequestSeq) return;
      sugBox.classList.remove('open');
      setStatusHtml(statusEl, statusColor('#dc2626', `⚠️ Сетевая ошибка: ${err.message}`));
    }
  }, 300);
}

export async function pickKyivPrediction(placeId, fallbackLabel) {
  const sugBox = document.getElementById('geo-suggestions');
  const statusEl = document.getElementById('ord-coords-status');
  sugBox.classList.remove('open');
  statusEl.textContent = 'Определяю координаты...';

  try {
    const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=uk`, {
      headers: {
        'X-Goog-Api-Key': CONFIG.GOOGLE_MAPS_KEY,
        'X-Goog-FieldMask': 'location,formattedAddress'
      }
    });
    const place = await res.json();
    if (res.ok && place.location) {
      selectGeoCandidate(
        place.location.latitude,
        place.location.longitude,
        stripCountry(place.formattedAddress || fallbackLabel)
      );
      return;
    }
  } catch (e) {
    console.warn('Place details fallback:', e);
  }

  document.getElementById('ord-address').value = fallbackLabel;
  await geocodeClientAddress(true);
}

export function geocodeClientAddress(autoSelectFirst = false) {
  return new Promise((resolve) => {
    const rawAddr = document.getElementById('ord-address').value.trim();
    const statusEl = document.getElementById('ord-coords-status');
    const sugBox = document.getElementById('geo-suggestions');
    const btn = document.getElementById('geo-btn');

    sugBox.classList.remove('open');
    sugBox.innerHTML = '';

    if (!rawAddr) {
      setStatusHtml(statusEl, statusColor('#dc2626', 'Введи улицу и номер дома'));
      return resolve(false);
    }

    const coordMatch = rawAddr.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
    if (coordMatch) {
      selectGeoCandidate(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]), rawAddr);
      return resolve(true);
    }

    if (!state.geocoder) {
      setStatusHtml(statusEl, statusColor('#d97706', 'Карта ещё не загрузилась. Попробуй через секунду или укажи точку на карте.'));
      return resolve(false);
    }

    btn.disabled = true;
    btn.textContent = '⏳...';
    statusEl.textContent = 'Поиск адреса в Google Картах...';

    const lower = rawAddr.toLowerCase();
    const hasCity = ['київ', 'киев', 'ірпінь', 'ирпень', 'буча', 'бровари', 'вишневе', 'бориспіль',
      'софіївська', 'петропавлівська', 'гатне', 'боярка'].some(city => lower.includes(city));
    const query = hasCity ? rawAddr : `Київ, ${rawAddr}`;

    const kyivBounds = new google.maps.LatLngBounds(
      new google.maps.LatLng(50.25, 30.20),
      new google.maps.LatLng(50.65, 30.85)
    );

    state.geocoder.geocode({
      address: query,
      bounds: kyivBounds,
      componentRestrictions: { country: 'UA' },
      language: 'uk'
    }, function (results, status) {
      btn.disabled = false;
      btn.textContent = '🔍 Найти';

      if (status === 'OK' && results && results.length > 0) {
        const parsed = results.slice(0, 5).map(r => ({
          lat: r.geometry.location.lat(),
          lng: r.geometry.location.lng(),
          title: stripCountry(r.formatted_address)
        }));

        parsed.sort((a, b) => {
          const isKyivA = a.title.toLowerCase().includes('київ') ? 0 : 1;
          const isKyivB = b.title.toLowerCase().includes('київ') ? 0 : 1;
          return isKyivA - isKyivB;
        });

        if (parsed.length === 1 || autoSelectFirst) {
          selectGeoCandidate(parsed[0].lat, parsed[0].lng, parsed[0].title);
          return resolve(true);
        }

        document.getElementById('ord-lat').value = parsed[0].lat.toFixed(6);
        document.getElementById('ord-lng').value = parsed[0].lng.toFixed(6);
        setStatusHtml(statusEl, '<span style="color:#059669;font-weight:600;">✅ Выбран 1-й вариант (или уточни ниже):</span>');
        sugBox.style.cssText = 'background:#1e293b !important; border:1px solid #334155 !important; border-radius:10px; overflow:hidden; margin-top:6px;';
        sugBox.innerHTML = parsed.map(item => `
          <div class="geo-sug-item" data-act="pickGeo" data-lat="${esc(item.lat)}" data-lng="${esc(item.lng)}" data-label="${esc(item.title)}" style="background:#1e293b !important; padding:10px 12px; border-bottom:1px solid #334155; cursor:pointer; color:#ffffff !important; font-size:13px;">
            <b>${esc(item.title)}</b>
          </div>`).join('');
        sugBox.classList.add('open');
        return resolve(true);
      }

      setStatusHtml(statusEl, statusColor('#d97706', '⚠️ Не найдено по тексту. Нажми 📍 рядом и укажи точку на карте.'));
      return resolve(false);
    });
  });
}
