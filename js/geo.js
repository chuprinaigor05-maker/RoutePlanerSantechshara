import { CONFIG } from './config.js';
import { state, tg } from './state.js';
import { esc } from './utils.js';

let safeGeoTimer = null;

export function selectGeoCandidate(lat, lng, fullLabel) {
  document.getElementById('ord-lat').value = lat.toFixed(6);
  document.getElementById('ord-lng').value = lng.toFixed(6);
  document.getElementById('ord-address').value = fullLabel;
  document.getElementById('geo-suggestions').classList.remove('open');
  document.getElementById('ord-coords-status').innerHTML = `<span style="color:#059669;font-weight:600;">✅ Google Maps: ${lat.toFixed(5)}, ${lng.toFixed(5)}</span>`;
  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
}

export function handleSafeAddressInput(rawVal) {
  const sugBox = document.getElementById('geo-suggestions');
  const statusEl = document.getElementById('ord-coords-status');

  document.getElementById('ord-lat').value = '';
  document.getElementById('ord-lng').value = '';

  const text = (rawVal || '').trim();
  if (safeGeoTimer) clearTimeout(safeGeoTimer);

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
          locationBias: {
            circle: {
              center: { latitude: 50.4501, longitude: 30.5234 },
              radius: 40000.0
            }
          }
        })
      });

      const data = await response.json();

      if (!response.ok || data.error) {
        sugBox.classList.remove('open');
        const errMsg = data.error ? data.error.message : `HTTP ${response.status}`;
        statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ Places (New): ${esc(errMsg)}</span>`;
        return;
      }

      const suggestions = data.suggestions || [];
      if (suggestions.length === 0) {
        sugBox.classList.remove('open');
        return;
      }

      const items = suggestions
        .map(s => s.placePrediction)
        .filter(Boolean)
        .map(p => {
          const fullText = p.text?.text || '';
          const mainText = p.structuredFormat?.mainText?.text || fullText;
          const secondaryText = (p.structuredFormat?.secondaryText?.text || '')
            .replace(', Україна', '')
            .replace(', Украина', '');
          const lower = fullText.toLowerCase();
          const rank = lower.includes('київ,') || lower.includes('киев,') ? 0 : (lower.includes('київська') || lower.includes('киевская') ? 1 : 2);
          return { placeId: p.placeId, fullText, mainText, secondaryText, rank };
        })
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 6);

      sugBox.innerHTML = items.map(item => {
        const label = item.fullText.replace(', Україна', '').replace(', Украина', '');
        return `
          <div class="geo-sug-item" data-act="pickPlace" data-place-id="${esc(item.placeId)}" data-label="${esc(label)}">
            <div style="font-weight:600;">${esc(item.mainText)}</div>
            ${item.secondaryText ? `<div class="small muted" style="margin-top:2px;">${esc(item.secondaryText)}</div>` : ''}
          </div>`;
      }).join('');
      sugBox.classList.add('open');
    } catch (err) {
      sugBox.classList.remove('open');
      statusEl.innerHTML = `<span style="color:#dc2626;">⚠️ Сетевая ошибка: ${esc(err.message)}</span>`;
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
      const cleanAddr = (place.formattedAddress || fallbackLabel).replace(', Україна', '').replace(', Украина', '');
      selectGeoCandidate(place.location.latitude, place.location.longitude, cleanAddr);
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
      statusEl.innerHTML = '<span style="color:#dc2626;">Введи улицу и номер дома</span>';
      return resolve(false);
    }

    const coordMatch = rawAddr.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
    if (coordMatch) {
      selectGeoCandidate(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]), rawAddr);
      return resolve(true);
    }

    if (!state.geocoder) return resolve(false);

    btn.disabled = true;
    btn.textContent = '⏳...';
    statusEl.textContent = 'Поиск адреса в Google Картах...';

    const lower = rawAddr.toLowerCase();
    const hasCity = lower.includes('київ') || lower.includes('киев') || lower.includes('ірпінь') || lower.includes('ирпень') ||
                    lower.includes('буча') || lower.includes('бровари') || lower.includes('вишневе') || lower.includes('бориспіль') ||
                    lower.includes('софіївська') || lower.includes('петропавлівська') || lower.includes('гатне') || lower.includes('боярка');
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
    }, function(results, status) {
      btn.disabled = false;
      btn.textContent = '🔍 Найти';

      if (status === 'OK' && results && results.length > 0) {
        const parsed = results.slice(0, 5).map(r => {
          const loc = r.geometry.location;
          const shortAddr = r.formatted_address.replace(', Украина', '').replace(', Україна', '');
          return { lat: loc.lat(), lng: loc.lng(), title: shortAddr };
        });

        parsed.sort((a, b) => {
          const isKyivA = a.title.toLowerCase().includes('київ') ? 0 : 1;
          const isKyivB = b.title.toLowerCase().includes('київ') ? 0 : 1;
          return isKyivA - isKyivB;
        });

        if (parsed.length === 1 || autoSelectFirst) {
          selectGeoCandidate(parsed[0].lat, parsed[0].lng, parsed[0].title);
          return resolve(true);
        } else {
          document.getElementById('ord-lat').value = parsed[0].lat.toFixed(6);
          document.getElementById('ord-lng').value = parsed[0].lng.toFixed(6);
          statusEl.innerHTML = `<span style="color:#059669;font-weight:600;">✅ Выбран 1-й вариант (или уточни ниже):</span>`;
          sugBox.innerHTML = parsed.map(item =>
            `<div class="geo-sug-item" data-act="pickGeo" data-lat="${esc(item.lat)}" data-lng="${esc(item.lng)}" data-label="${esc(item.title)}"><b>${esc(item.title)}</b></div>`
          ).join('');
          sugBox.classList.add('open');
          return resolve(true);
        }
      } else {
        statusEl.innerHTML = '<span style="color:#d97706;">⚠️ Не найдено по тексту. Нажми 📍 рядом и укажи точку на карте.</span>';
        return resolve(false);
      }
    });
  });
}
