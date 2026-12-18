/* ==========================================================================
 * Marine Guard — Frontend Application
 * 100% compatible with Flask Backend at API_BASE_URL
 * ========================================================================== */

// Single configurable Backend Base URL (change to http://<BACKEND_IP>:5000 as needed)
const API_BASE_URL = 'http://127.0.0.1:5000';
const FETCH_TIMEOUT_MS = 2000;
const POLL_INTERVAL_MS = 2500;

(function () {
  'use strict';

  // --- Application State ---
  let zones = [];
  let alerts = [];
  let vessels = [];
  let isOfflineFallback = false;
  let pollingEnabled = true;
  let pollTimer = null;
  let currentAlertFilter = 'all';
  let selectedVesselId = null;

  // Map Viewport (Centered on Agadir Coast, Morocco)
  const AGADIR_CENTER = { lat: 30.40, lng: -9.75 };
  let panX = 0;
  let panY = 0;
  let zoomFactor = 1.0;

  // --- Helpers ---
  function normalizeSeverity(sev) {
    const s = String(sev || 'none').trim().toLowerCase();
    if (s === 'critical') return 'critical';
    if (s === 'low') return 'low';
    return 'none';
  }

  function severityDisplayLabel(sev) {
    const norm = normalizeSeverity(sev);
    if (norm === 'critical') return 'CRITICAL';
    if (norm === 'low') return 'LOW';
    return 'NOMINAL';
  }

  function severityBadgeClass(sev) {
    const norm = normalizeSeverity(sev);
    if (norm === 'critical') return 'bg-critical-container text-on-critical-container';
    if (norm === 'low') return 'bg-warning-container text-on-warning-container';
    return 'bg-nominal-container text-on-nominal-container';
  }

  function showToast(msg) {
    const toast = document.getElementById('status-toast');
    document.getElementById('status-toast-text').textContent = msg;
    toast.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { toast.hidden = true; }, 3000);
  }

  function updateConnectionBadge(offline) {
    isOfflineFallback = offline;
    const badge = document.getElementById('connection-badge');
    const label = document.getElementById('connection-label');
    if (offline) {
      badge.className = 'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-sm bg-warning-container text-on-warning-container font-label text-label-sm';
      badge.querySelector('span').className = 'w-2 h-2 rounded-full bg-warning';
      label.textContent = 'Fallback / Offline';
    } else {
      badge.className = 'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-sm bg-nominal-container text-on-nominal-container font-label text-label-sm';
      badge.querySelector('span').className = 'w-2 h-2 rounded-full bg-nominal';
      label.textContent = 'API Online';
    }
  }

  // --- API Integration with 2000ms Timeout & Automatic Fallback ---
  async function fetchWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function deriveVesselsFromAlerts(alertList) {
    const map = new Map();
    for (const a of alertList) {
      if (!map.has(a.vessel_id)) {
        map.set(a.vessel_id, {
          vessel_id: a.vessel_id,
          lat: a.lat,
          lng: a.lng,
          speed_knots: a.speed_knots,
          timestamp: a.timestamp,
          in_protected_zone: true,
          zone_id: a.zone_id,
          severity: a.severity
        });
      }
    }
    // Add a nominal offshore vessel for Agadir context when offline
    if (!map.has('VSL-MA-901')) {
      map.set('VSL-MA-901', {
        vessel_id: 'VSL-MA-901',
        lat: 30.445,
        lng: -9.875,
        speed_knots: 11.4,
        timestamp: new Date().toISOString(),
        in_protected_zone: false,
        zone_id: null,
        severity: 'none'
      });
    }
    return Array.from(map.values());
  }

  // GET /api/zones -> direct array []
  async function loadZones() {
    try {
      const data = await fetchWithTimeout(`${API_BASE_URL}/api/zones`);
      zones = Array.isArray(data) ? data : [];
      updateConnectionBadge(false);
    } catch (_err) {
      const fallback = await fetch('./fallback/zones.json').then(r => r.json());
      zones = Array.isArray(fallback) ? fallback : [];
      updateConnectionBadge(true);
    }
  }

  // GET /api/alerts & GET /api/vessels -> direct arrays []
  async function syncLiveState() {
    let anyFailed = false;
    try {
      const alertsData = await fetchWithTimeout(`${API_BASE_URL}/api/alerts`);
      alerts = Array.isArray(alertsData) ? alertsData : [];
    } catch (_err) {
      anyFailed = true;
      if (!alerts.length) {
        try {
          const fbAlerts = await fetch('./fallback/alerts.json').then(r => r.json());
          alerts = Array.isArray(fbAlerts) ? fbAlerts : [];
        } catch (_e2) {
          alerts = [];
        }
      }
    }

    try {
      const vesselsData = await fetchWithTimeout(`${API_BASE_URL}/api/vessels`);
      vessels = Array.isArray(vesselsData) ? vesselsData : [];
    } catch (_err) {
      anyFailed = true;
      if (!vessels.length) {
        vessels = deriveVesselsFromAlerts(alerts);
      }
    }

    updateConnectionBadge(anyFailed);
    if (!selectedVesselId && vessels.length) {
      selectedVesselId = vessels[0].vessel_id;
    }
    renderAll();
  }

  // POST /api/tracking -> { vessel_id, lat, lng, speed_knots, timestamp }
  async function sendTrackingPoint(payload) {
    try {
      await fetchWithTimeout(`${API_BASE_URL}/api/tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      showToast(`Tracking point sent for ${payload.vessel_id}`);
      await syncLiveState();
    } catch (_err) {
      // Offline simulation fallback: update local vessel state directly
      const existing = vessels.find(v => v.vessel_id === payload.vessel_id);
      const matchedZone = zones.find(z => pointInPolygon(payload.lat, payload.lng, z.polygon));
      const sev = matchedZone ? (payload.speed_knots <= matchedZone.max_speed_knots ? 'critical' : 'low') : 'none';
      const updatedVessel = {
        vessel_id: payload.vessel_id,
        lat: payload.lat,
        lng: payload.lng,
        speed_knots: payload.speed_knots,
        timestamp: payload.timestamp,
        in_protected_zone: !!matchedZone,
        zone_id: matchedZone ? matchedZone.id : null,
        severity: sev
      };
      if (existing) Object.assign(existing, updatedVessel);
      else vessels.unshift(updatedVessel);

      if (matchedZone) {
        alerts.unshift({
          id: `ALT-LOC-${Date.now().toString().slice(-4)}`,
          vessel_id: payload.vessel_id,
          zone_id: matchedZone.id,
          zone_name: matchedZone.name,
          lat: payload.lat,
          lng: payload.lng,
          speed_knots: payload.speed_knots,
          severity: sev,
          timestamp: payload.timestamp,
          created_at: new Date().toISOString()
        });
      }
      selectedVesselId = payload.vessel_id;
      updateConnectionBadge(true);
      renderAll();
      showToast(`Offline simulation applied for ${payload.vessel_id}`);
    }
  }

  // POST /api/reset -> resets alerts
  async function resetAlerts() {
    try {
      await fetchWithTimeout(`${API_BASE_URL}/api/reset`, { method: 'POST' });
      showToast('Backend alerts reset.');
      await syncLiveState();
    } catch (_err) {
      alerts = [];
      renderAll();
      showToast('Alerts cleared locally (Offline mode).');
    }
  }

  // --- Geospatial Helpers ([lat, lng] order preserved) ---
  function pointInPolygon(lat, lng, polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) return false;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const xi = polygon[i][0], yi = polygon[i][1];
      const xj = polygon[j][0], yj = polygon[j][1];
      const intersect = ((yi > lng) !== (yj > lng)) && (lat < (xj - xi) * (lng - yi) / ((yj - yi) || 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  // --- Canvas Maritime Chart Renderer ---
  const canvas = document.getElementById('marine-canvas');
  const ctx = canvas.getContext('2d');

  function latLngToXY(lat, lng) {
    const scale = 920 * zoomFactor;
    const cx = canvas.width / 2 + panX;
    const cy = canvas.height / 2 + panY;
    const x = cx + (lng - AGADIR_CENTER.lng) * scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180);
    const y = cy - (lat - AGADIR_CENTER.lat) * scale;
    return { x, y };
  }

  function xyToLatLng(x, y) {
    const scale = 920 * zoomFactor;
    const cx = canvas.width / 2 + panX;
    const cy = canvas.height / 2 + panY;
    const lat = AGADIR_CENTER.lat - (y - cy) / scale;
    const lng = AGADIR_CENTER.lng + (x - cx) / (scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180));
    return { lat, lng };
  }

  function drawMap() {
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && (canvas.width !== rect.width || canvas.height !== rect.height)) {
      canvas.width = rect.width;
      canvas.height = rect.height;
    }
    if (!canvas.width || !canvas.height) return;

    ctx.fillStyle = '#0A0F11';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Lat/Lng Graticule
    ctx.strokeStyle = 'rgba(62, 72, 77, 0.35)';
    ctx.lineWidth = 1;
    ctx.font = '11px "DM Mono", monospace';
    ctx.fillStyle = '#6E797E';
    for (let lat = 29.8; lat <= 31.0; lat += 0.1) {
      const p1 = latLngToXY(lat, -10.5);
      const p2 = latLngToXY(lat, -9.2);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      if (p1.y > 18 && p1.y < canvas.height - 18) {
        ctx.fillText(lat.toFixed(2) + '°N', 10, p1.y - 4);
      }
    }
    for (let lng = -10.4; lng <= -9.2; lng += 0.1) {
      const p1 = latLngToXY(31.0, lng);
      const p2 = latLngToXY(29.8, lng);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }

    // Stylized Agadir Coastline (East edge)
    const agadirCoast = [
      [30.90, -9.85], [30.63, -9.89], [30.52, -9.70], [30.42, -9.60],
      [30.28, -9.62], [30.05, -9.68], [29.80, -9.75], [29.80, -9.00], [30.90, -9.00]
    ];
    ctx.fillStyle = '#171C1E';
    ctx.strokeStyle = '#3E484D';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    agadirCoast.forEach((pt, idx) => {
      const p = latLngToXY(pt[0], pt[1]);
      if (idx === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    const agadirCity = latLngToXY(30.4202, -9.5981);
    ctx.fillStyle = '#BDC8CE';
    ctx.font = '600 11px "Geist", sans-serif';
    ctx.fillText('AGADIR', agadirCity.x + 8, agadirCity.y + 4);

    // Protected Zones ([lat, lng] polygon order)
    if (document.getElementById('layer-zones').checked) {
      for (const z of zones) {
        if (!Array.isArray(z.polygon) || !z.polygon.length) continue;
        ctx.beginPath();
        z.polygon.forEach((pt, idx) => {
          const p = latLngToXY(pt[0], pt[1]);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.closePath();
        ctx.fillStyle = 'rgba(108, 211, 247, 0.14)';
        ctx.fill();
        ctx.strokeStyle = '#6CD3F7';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        const labelPos = latLngToXY(z.polygon[0][0], z.polygon[0][1]);
        ctx.fillStyle = '#DFE3E6';
        ctx.font = '600 11px "Geist", sans-serif';
        ctx.fillText(z.name, labelPos.x + 6, labelPos.y + 14);
      }
    }

    // Vessels
    const showLabels = document.getElementById('layer-labels').checked;
    for (const v of vessels) {
      const sev = normalizeSeverity(v.severity);
      const color = sev === 'critical' ? '#EF4444' : sev === 'low' ? '#F59E0B' : '#10B981';
      const pos = latLngToXY(v.lat, v.lng);
      v._screenX = pos.x;
      v._screenY = pos.y;

      if (v.vessel_id === selectedVesselId) {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, 14, 0, Math.PI * 2);
        ctx.strokeStyle = '#6CD3F7';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#0A0F11';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (showLabels || v.vessel_id === selectedVesselId || sev !== 'none') {
        ctx.font = '500 11px "DM Mono", monospace';
        ctx.fillStyle = '#DFE3E6';
        ctx.fillText(v.vessel_id, pos.x + 10, pos.y + 4);
      }
    }
  }

  // --- UI Renderers ---
  function renderHUD() {
    const criticalCount = alerts.filter(a => normalizeSeverity(a.severity) === 'critical').length;
    document.getElementById('hud-vessels-count').textContent = vessels.length;
    document.getElementById('hud-critical-count').textContent = criticalCount;
    document.getElementById('hud-zones-count').textContent = zones.length;
    document.getElementById('alerts-count-badge').textContent = alerts.length;
    document.getElementById('kpi-vessels').textContent = vessels.length;
    document.getElementById('kpi-alerts').textContent = alerts.length;
    document.getElementById('kpi-critical').textContent = criticalCount;
    document.getElementById('kpi-zones').textContent = zones.length;
  }

  function renderAlertsFeed() {
    const feed = document.getElementById('alerts-feed');
    const filtered = currentAlertFilter === 'all'
      ? alerts
      : alerts.filter(a => normalizeSeverity(a.severity) === currentAlertFilter);

    if (!filtered.length) {
      feed.innerHTML = '<div class="p-gutter-lg text-center text-body-sm text-dark-on-surface-variant">No active alerts matching filter.</div>';
      return;
    }

    feed.innerHTML = filtered.map(a => `
      <article class="bg-dark-surface-container border border-dark-outline-variant rounded-lg p-gutter-md flex flex-col gap-gutter-xs">
        <header class="flex items-start justify-between gap-gutter-sm">
          <div>
            <h3 class="font-title text-title-md text-dark-on-surface">${a.vessel_id}</h3>
            <p class="font-mono text-mono-sm text-dark-on-surface-variant tabular-nums">${a.id} · ${a.zone_id}</p>
          </div>
          <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(a.severity)}">${severityDisplayLabel(a.severity)}</span>
        </header>
        <p class="text-body-sm text-dark-on-surface-variant">${a.zone_name} · ${Number(a.speed_knots).toFixed(1)} kts</p>
        <div class="flex items-center justify-between gap-gutter-xs pt-gutter-xs border-t border-dark-outline-variant/60 mt-gutter-xs">
          <span class="font-mono text-mono-sm text-dark-primary tabular-nums">${Number(a.lat).toFixed(3)}, ${Number(a.lng).toFixed(3)}</span>
          <button type="button" data-locate-vessel="${a.vessel_id}" class="px-gutter-sm py-gutter-xs rounded bg-dark-surface-container-high border border-dark-outline-variant text-dark-on-surface font-label text-label-sm hover:bg-dark-surface-bright">
            Locate
          </button>
        </div>
      </article>
    `).join('');
  }

  function renderInspector() {
    const v = vessels.find(x => x.vessel_id === selectedVesselId);
    const box = document.getElementById('vessel-inspector');
    if (!v) { box.hidden = true; return; }
    box.hidden = false;
    document.getElementById('insp-vessel-id').textContent = v.vessel_id;
    document.getElementById('insp-timestamp').textContent = v.timestamp || '--';
    document.getElementById('insp-speed').textContent = `${Number(v.speed_knots).toFixed(1)} kts`;
    document.getElementById('insp-in-zone').textContent = v.in_protected_zone ? 'Yes' : 'No';
    document.getElementById('insp-coords').textContent = `${Number(v.lat).toFixed(4)}, ${Number(v.lng).toFixed(4)}`;
    document.getElementById('insp-zone-id').textContent = v.zone_id || 'Outside protected zones';

    const badge = document.getElementById('insp-severity-badge');
    badge.textContent = severityDisplayLabel(v.severity);
    badge.className = `px-gutter-xs py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(v.severity)}`;
  }

  function renderZonesGrid() {
    const grid = document.getElementById('zones-grid');
    grid.innerHTML = zones.map(z => `
      <article class="bg-dark-surface-container border border-dark-outline-variant rounded-lg p-gutter-lg flex flex-col gap-gutter-sm">
        <div class="flex items-start justify-between gap-gutter-sm">
          <div>
            <span class="font-mono text-mono-sm text-dark-primary">${z.id}</span>
            <h2 class="font-headline text-title-md text-dark-on-surface mt-0.5">${z.name}</h2>
          </div>
          <span class="px-gutter-sm py-0.5 rounded-sm bg-dark-surface-container-high font-mono text-mono-sm text-dark-on-surface-variant">${z.coordinate_order || 'lat,lng'}</span>
        </div>
        <p class="text-body-sm text-dark-on-surface-variant"><strong class="text-dark-on-surface">Species:</strong> ${z.species_protected}</p>
        <div class="font-mono text-mono-sm text-dark-on-surface-variant tabular-nums">
          Window: ${z.active_from} to ${z.active_to}
        </div>
        <div class="font-mono text-mono-sm text-dark-on-surface tabular-nums">
          Max Speed: ${z.max_speed_knots} kts
        </div>
        <div class="pt-gutter-sm border-t border-dark-outline-variant flex justify-end">
          <button type="button" data-locate-zone="${z.id}" class="px-gutter-sm py-gutter-xs rounded bg-dark-surface-container-high border border-dark-outline-variant text-dark-on-surface font-label text-label-sm hover:bg-dark-surface-bright">
            Locate on Map
          </button>
        </div>
      </article>
    `).join('');
  }

  function renderTables() {
    document.getElementById('vessels-table-body').innerHTML = vessels.map(v => `
      <tr class="hover:bg-dark-surface-container-high/50">
        <td class="px-gutter-lg py-gutter-md text-dark-on-surface font-semibold">${v.vessel_id}</td>
        <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(v.lat).toFixed(4)}, ${Number(v.lng).toFixed(4)}</td>
        <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(v.speed_knots).toFixed(1)}</td>
        <td class="px-gutter-lg py-gutter-md">${v.in_protected_zone ? 'true' : 'false'}</td>
        <td class="px-gutter-lg py-gutter-md text-dark-primary">${v.zone_id || '--'}</td>
        <td class="px-gutter-lg py-gutter-md">
          <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(v.severity)}">${severityDisplayLabel(v.severity)}</span>
        </td>
        <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant tabular-nums">${v.timestamp || '--'}</td>
      </tr>
    `).join('');

    const q = document.getElementById('history-search').value.trim().toLowerCase();
    const sevFilter = document.getElementById('history-severity-filter').value;
    const filteredAlerts = alerts.filter(a => {
      const matchSev = sevFilter === 'all' || normalizeSeverity(a.severity) === sevFilter;
      const matchText = !q || a.vessel_id.toLowerCase().includes(q) || a.zone_name.toLowerCase().includes(q);
      return matchSev && matchText;
    });

    document.getElementById('alerts-history-body').innerHTML = filteredAlerts.map(a => `
      <tr class="hover:bg-dark-surface-container-high/50">
        <td class="px-gutter-lg py-gutter-md text-dark-primary">${a.id}</td>
        <td class="px-gutter-lg py-gutter-md text-dark-on-surface">${a.vessel_id}</td>
        <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant">${a.zone_name}</td>
        <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(a.lat).toFixed(4)}, ${Number(a.lng).toFixed(4)}</td>
        <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(a.speed_knots).toFixed(1)}</td>
        <td class="px-gutter-lg py-gutter-md">
          <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(a.severity)}">${severityDisplayLabel(a.severity)}</span>
        </td>
        <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant tabular-nums">${a.created_at || a.timestamp}</td>
      </tr>
    `).join('');
  }

  function renderAll() {
    renderHUD();
    renderAlertsFeed();
    renderInspector();
    renderZonesGrid();
    renderTables();
    drawMap();
  }

  // --- Navigation & Map Interactions ---
  function switchTab(tab) {
    document.getElementById('view-map').hidden = tab !== 'map';
    document.getElementById('view-zones').hidden = tab !== 'zones';
    document.getElementById('view-history').hidden = tab !== 'history';
    document.querySelectorAll('.nav-tab').forEach(b => {
      const active = b.dataset.tab === tab;
      b.className = active
        ? 'nav-tab inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-sm font-label text-label-lg bg-dark-primary text-dark-on-primary'
        : 'nav-tab inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-sm font-label text-label-lg text-dark-on-surface-variant hover:text-dark-on-surface';
    });
    if (tab === 'map') drawMap();
  }

  function focusLatLng(lat, lng, targetZoom = 1.35) {
    zoomFactor = targetZoom;
    const scale = 920 * zoomFactor;
    panX = -(lng - AGADIR_CENTER.lng) * scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180);
    panY = (lat - AGADIR_CENTER.lat) * scale;
    drawMap();
  }

  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('polling-toggle-btn').addEventListener('click', () => {
    pollingEnabled = !pollingEnabled;
    document.getElementById('polling-icon').textContent = pollingEnabled ? 'pause' : 'play_arrow';
    document.getElementById('polling-label').textContent = pollingEnabled ? 'LIVE (2.5s)' : 'PAUSED';
  });

  document.getElementById('refresh-now-btn').addEventListener('click', async () => {
    await loadZones();
    await syncLiveState();
    showToast('Synchronized with backend.');
  });

  document.getElementById('reset-alerts-btn').addEventListener('click', resetAlerts);
  document.getElementById('layer-zones').addEventListener('change', drawMap);
  document.getElementById('layer-labels').addEventListener('change', drawMap);
  document.getElementById('zoom-in-btn').addEventListener('click', () => { zoomFactor = Math.min(3.5, zoomFactor * 1.25); drawMap(); });
  document.getElementById('zoom-out-btn').addEventListener('click', () => { zoomFactor = Math.max(0.5, zoomFactor / 1.25); drawMap(); });
  document.getElementById('zoom-reset-btn').addEventListener('click', () => { panX = 0; panY = 0; zoomFactor = 1.0; drawMap(); });
  document.getElementById('close-inspector-btn').addEventListener('click', () => { selectedVesselId = null; renderInspector(); drawMap(); });
  document.getElementById('close-zp-btn').addEventListener('click', () => { document.getElementById('zone-popover').hidden = true; });

  // Drag-to-pan & wheel zoom
  let isDragging = false, dragMoved = false, startX = 0, startY = 0, startPanX = 0, startPanY = 0;
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    isDragging = true; dragMoved = false;
    startX = e.clientX; startY = e.clientY; startPanX = panX; startPanY = panY;
  });
  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - startX, dy = e.clientY - startY;
    if (Math.hypot(dx, dy) > 4) {
      dragMoved = true;
      panX = startPanX + dx; panY = startPanY + dy;
      drawMap();
    }
  });
  window.addEventListener('mouseup', () => { isDragging = false; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const nextZoom = Math.max(0.5, Math.min(3.5, zoomFactor * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    zoomFactor = nextZoom;
    drawMap();
  }, { passive: false });

  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const ll = xyToLatLng(e.clientX - rect.left, e.clientY - rect.top);
    document.getElementById('cursor-coords').textContent = `${ll.lat.toFixed(4)}, ${ll.lng.toFixed(4)}`;
  });

  canvas.addEventListener('click', (e) => {
    if (dragMoved) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const ll = xyToLatLng(x, y);

    const hitVessel = vessels.find(v => Math.hypot((v._screenX || 0) - x, (v._screenY || 0) - y) < 16);
    if (hitVessel) {
      selectedVesselId = hitVessel.vessel_id;
      document.getElementById('zone-popover').hidden = true;
      renderInspector();
      drawMap();
      return;
    }

    const hitZone = zones.find(z => pointInPolygon(ll.lat, ll.lng, z.polygon));
    const zp = document.getElementById('zone-popover');
    if (hitZone) {
      document.getElementById('zp-name').textContent = hitZone.name;
      document.getElementById('zp-id').textContent = hitZone.id;
      document.getElementById('zp-species').textContent = `Species: ${hitZone.species_protected}`;
      document.getElementById('zp-window').textContent = `Active: ${hitZone.active_from} to ${hitZone.active_to}`;
      document.getElementById('zp-speed').textContent = `Max Speed: ${hitZone.max_speed_knots} kts`;
      zp.style.left = Math.min(Math.max(16, x + 12), Math.max(16, canvas.width - 304)) + 'px';
      zp.style.top = Math.min(Math.max(16, y + 12), Math.max(16, canvas.height - 160)) + 'px';
      zp.hidden = false;
    } else {
      zp.hidden = true;
    }
  });

  // Alert severity filters
  document.querySelectorAll('.alert-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentAlertFilter = btn.dataset.alertFilter;
      document.querySelectorAll('.alert-filter-btn').forEach(b => {
        const act = b.dataset.alertFilter === currentAlertFilter;
        b.className = act
          ? 'alert-filter-btn px-gutter-sm py-gutter-xs rounded-sm bg-dark-primary text-dark-on-primary font-label text-label-sm'
          : 'alert-filter-btn px-gutter-sm py-gutter-xs rounded-sm bg-dark-surface-container text-dark-on-surface-variant hover:text-dark-on-surface font-label text-label-sm';
      });
      renderAlertsFeed();
    });
  });

  // GeoJSON Export (Flips [lat, lng] -> [lng, lat] ONLY inside export action)
  document.getElementById('export-geojson-btn').addEventListener('click', () => {
    const featureCollection = {
      type: 'FeatureCollection',
      features: zones.map(z => ({
        type: 'Feature',
        properties: {
          id: z.id,
          name: z.name,
          species_protected: z.species_protected,
          active_from: z.active_from,
          active_to: z.active_to,
          max_speed_knots: z.max_speed_knots
        },
        geometry: {
          type: 'Polygon',
          coordinates: [z.polygon.map(pt => [pt[1], pt[0]])]
        }
      }))
    };
    document.getElementById('geojson-output').textContent = JSON.stringify(featureCollection, null, 2);
    document.getElementById('geojson-preview-box').hidden = false;
  });
  document.getElementById('close-geojson-btn').addEventListener('click', () => {
    document.getElementById('geojson-preview-box').hidden = true;
  });

  // Locate buttons
  document.body.addEventListener('click', (e) => {
    const vBtn = e.target.closest('[data-locate-vessel]');
    if (vBtn) {
      const v = vessels.find(x => x.vessel_id === vBtn.dataset.locateVessel);
      if (v) {
        switchTab('map');
        selectedVesselId = v.vessel_id;
        renderInspector();
        focusLatLng(v.lat, v.lng, 1.45);
      }
    }
    const zBtn = e.target.closest('[data-locate-zone]');
    if (zBtn) {
      const z = zones.find(x => x.id === zBtn.dataset.locateZone);
      if (z && z.polygon.length) {
        const cLat = z.polygon.reduce((s, p) => s + p[0], 0) / z.polygon.length;
        const cLng = z.polygon.reduce((s, p) => s + p[1], 0) / z.polygon.length;
        switchTab('map');
        focusLatLng(cLat, cLng, 1.35);
      }
    }
  });

  // Simulation Modal (POST /api/tracking)
  const simModal = document.getElementById('sim-tracking-modal');
  document.getElementById('open-sim-modal-btn').addEventListener('click', () => simModal.showModal());
  document.getElementById('close-sim-modal-btn').addEventListener('click', () => simModal.close());
  document.querySelectorAll('.sim-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      if (p === 'cap-ghir') {
        document.getElementById('sim-vessel-id').value = 'VSL-MA-204';
        document.getElementById('sim-lat').value = '30.6020';
        document.getElementById('sim-lng').value = '-9.8850';
        document.getElementById('sim-speed').value = '3.2';
      } else if (p === 'agadir-bay') {
        document.getElementById('sim-vessel-id').value = 'VSL-ES-089';
        document.getElementById('sim-lat').value = '30.4050';
        document.getElementById('sim-lng').value = '-9.6680';
        document.getElementById('sim-speed').value = '7.4';
      } else {
        document.getElementById('sim-vessel-id').value = 'VSL-MA-901';
        document.getElementById('sim-lat').value = '30.4450';
        document.getElementById('sim-lng').value = '-9.8750';
        document.getElementById('sim-speed').value = '11.4';
      }
    });
  });

  document.getElementById('sim-tracking-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      vessel_id: document.getElementById('sim-vessel-id').value.trim(),
      lat: Number(document.getElementById('sim-lat').value),
      lng: Number(document.getElementById('sim-lng').value),
      speed_knots: Number(document.getElementById('sim-speed').value),
      timestamp: new Date().toISOString()
    };
    simModal.close();
    await sendTrackingPoint(payload);
  });

  document.getElementById('history-search').addEventListener('input', renderTables);
  document.getElementById('history-severity-filter').addEventListener('change', renderTables);

  // --- Initialization & Light Polling ---
  function updateClock() {
    document.getElementById('utc-clock').textContent = new Date().toISOString().slice(11, 19) + ' UTC';
  }

  async function init() {
    updateClock();
    drawMap();
    setInterval(updateClock, 1000);
    await loadZones();
    await syncLiveState();
    pollTimer = setInterval(() => {
      if (pollingEnabled) syncLiveState();
    }, POLL_INTERVAL_MS);
    window.addEventListener('resize', drawMap);
  }

  init();
})();
