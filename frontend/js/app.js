/* ==========================================================================
- Marine Guard — Frontend Application
- 100% compatible with Flask Backend at API_BASE_URL
- ========================================================================== */

// Single configurable Backend Base URL (change to http://<BACKEND_IP>:5000 as needed)
const API_BASE_URL = 'http://127.0.0.1:5000';
const FETCH_TIMEOUT_MS = 2000;
const POLL_INTERVAL_MS = 2500;
const MAX_TRAIL_POINTS = 12;

(function () {
  'use strict';

  // --- Application State ---
  let zones = [];
  let alerts = [];
  let vessels = [];
  const vesselTrails = new Map();
  let isOfflineFallback = false;
  let pollingEnabled = true;
  let pollTimer = null;
  let currentAlertFilter = 'all';
  let selectedVesselId = null;

  // Map Viewport (Centered to frame all 5 Agadir Coast zones: 30.04°N -> 30.66°N)
  const AGADIR_CENTER = { lat: 30.35, lng: -9.76 };
  const BASE_SCALE = 760;
  let panX = 0;
  let panY = 0;
  let zoomFactor = 1.0;

  // --- Helpers ---
  function byId(id) {
    return document.getElementById(id) || null;
  }

  function setText(id, value) {
    const el = byId(id);
    if (el) el.textContent = value;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatSpecies(species) {
    if (Array.isArray(species)) {
      return species.length ? species.map(escapeHtml).join(', ') : '--';
    }
    return species ? escapeHtml(species) : '--';
  }

  function isDateActiveForZone(zone, timestampStr) {
    const start = zone && zone.active_from;
    const end = zone && zone.active_to;
    if (!start || !end) return true;
    const datePart = String(timestampStr || new Date().toISOString()).slice(0, 10);
    return start <= datePart && datePart <= end;
  }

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

  function getAlertReason(item) {
    if (item && item.reason) return String(item.reason);
    const sev = normalizeSeverity(item && item.severity);
    if (sev === 'critical') return 'Speed below zone threshold inside active protected zone';
    if (sev === 'low') return 'Transit inside protected zone above fishing speed';
    return 'Outside active protected zones';
  }

  function recordVesselTrail(v) {
    if (!v || !v.vessel_id) return;
    const lat = Number(v.lat);
    const lng = Number(v.lng);
    if (Number.isNaN(lat) || Number.isNaN(lng)) return;

    const trail = vesselTrails.get(v.vessel_id) || [];
    const last = trail[trail.length - 1];
    if (!last || Math.abs(last.lat - lat) > 1e-6 || Math.abs(last.lng - lng) > 1e-6) {
      trail.push({ lat, lng, severity: normalizeSeverity(v.severity) });
      if (trail.length > MAX_TRAIL_POINTS) trail.shift();
      vesselTrails.set(v.vessel_id, trail);
    }
  }

  function showToast(msg) {
    const toast = byId('status-toast');
    setText('status-toast-text', msg);
    if (!toast) return;
    toast.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { toast.hidden = true; }, 3000);
  }

  function updateConnectionBadge(state) {
    const isOffline = state === 'offline';
    const isPartial = state === 'partial';
    isOfflineFallback = isOffline || isPartial;

    const badge = byId('connection-badge');
    const label = byId('connection-label');
    if (!badge || !label) return;

    const dot = badge.querySelector('span');
    if (isOffline) {
      badge.className = 'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-sm bg-warning-container text-on-warning-container font-label text-label-sm';
      if (dot) dot.className = 'w-2 h-2 rounded-full bg-warning';
      label.textContent = 'Fallback / Offline';
    } else if (isPartial) {
      badge.className = 'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-sm bg-warning-container text-on-warning-container font-label text-label-sm';
      if (dot) dot.className = 'w-2 h-2 rounded-full bg-warning';
      label.textContent = 'Partial Sync';
    } else {
      badge.className = 'inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-sm bg-nominal-container text-on-nominal-container font-label text-label-sm';
      if (dot) dot.className = 'w-2 h-2 rounded-full bg-nominal';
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

  async function fetchFallbackJson(path) {
    try {
      const res = await fetch(path);
      if (!res.ok) throw new Error(`Fallback HTTP ${res.status}`);
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (_err) {
      return [];
    }
  }

  function deriveVesselsFromAlerts(alertList) {
    const map = new Map();
    for (const a of alertList) {
      if (!map.has(a.vessel_id)) {
        map.set(a.vessel_id, {
          vessel_id: a.vessel_id,
          lat: Number(a.lat),
          lng: Number(a.lng),
          speed_knots: Number(a.speed_knots ?? 0),
          timestamp: a.timestamp || a.created_at || new Date().toISOString(),
          in_protected_zone: true,
          zone_id: a.zone_id,
          severity: normalizeSeverity(a.severity),
          reason: a.reason || ''
        });
      }
    }
    if (!map.has('VSL-MA-901')) {
      map.set('VSL-MA-901', {
        vessel_id: 'VSL-MA-901',
        lat: 30.445,
        lng: -9.96,
        speed_knots: 11.4,
        timestamp: new Date().toISOString(),
        in_protected_zone: false,
        zone_id: null,
        severity: 'none',
        reason: 'Outside active protected zones'
      });
    }
    return Array.from(map.values());
  }

  // GET /api/zones -> direct array []
  async function loadZones() {
    try {
      const data = await fetchWithTimeout(`${API_BASE_URL}/api/zones`);
      zones = Array.isArray(data) ? data : [];
      updateConnectionBadge('online');
    } catch (_err) {
      zones = await fetchFallbackJson('./fallback/zones.json');
      updateConnectionBadge('offline');
    }
  }

  // GET /api/alerts & GET /api/vessels -> direct arrays []
  async function syncLiveState() {
    let alertsOk = false;
    let vesselsOk = false;

    try {
      const alertsData = await fetchWithTimeout(`${API_BASE_URL}/api/alerts`);
      alerts = Array.isArray(alertsData) ? alertsData : [];
      alertsOk = true;
    } catch (_err) {
      if (!alerts.length) {
        alerts = await fetchFallbackJson('./fallback/alerts.json');
      }
    }

    try {
      const vesselsData = await fetchWithTimeout(`${API_BASE_URL}/api/vessels`);
      vessels = Array.isArray(vesselsData) ? vesselsData : [];
      vesselsOk = true;
    } catch (_err) {
      if (!vessels.length) {
        vessels = deriveVesselsFromAlerts(alerts);
      }
    }

    vessels.forEach(recordVesselTrail);

    if (alertsOk && vesselsOk) {
      updateConnectionBadge('online');
    } else if (alertsOk || vesselsOk) {
      updateConnectionBadge('partial');
    } else {
      updateConnectionBadge('offline');
    }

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
      const existing = vessels.find(v => v.vessel_id === payload.vessel_id);
      const matchedZone = zones.find(
        z => isDateActiveForZone(z, payload.timestamp) && pointInPolygon(payload.lat, payload.lng, z.polygon)
      );
      const maxSpeed = matchedZone ? Number(matchedZone.max_speed_knots ?? 4.0) : 4.0;
      const isCritical = !!matchedZone && Number(payload.speed_knots) < maxSpeed;
      const sev = matchedZone ? (isCritical ? 'critical' : 'low') : 'none';
      const reason = matchedZone
        ? (isCritical
          ? `Speed ${Number(payload.speed_knots).toFixed(1)} kts < ${maxSpeed.toFixed(1)} kts in ${matchedZone.id}`
          : `Transit inside ${matchedZone.id} (${Number(payload.speed_knots).toFixed(1)} kts)`)
        : 'Outside active protected zones';

      const updatedVessel = {
        vessel_id: payload.vessel_id,
        lat: Number(payload.lat),
        lng: Number(payload.lng),
        speed_knots: Number(payload.speed_knots),
        timestamp: payload.timestamp,
        in_protected_zone: !!matchedZone,
        zone_id: matchedZone ? matchedZone.id : null,
        severity: sev,
        reason
      };
      if (existing) Object.assign(existing, updatedVessel);
      else vessels.unshift(updatedVessel);
      recordVesselTrail(updatedVessel);

      if (matchedZone && isCritical) {
        alerts.unshift({
          id: `ALT-LOC-${Date.now().toString().slice(-4)}`,
          vessel_id: payload.vessel_id,
          zone_id: matchedZone.id,
          zone_name: matchedZone.name,
          lat: Number(payload.lat),
          lng: Number(payload.lng),
          speed_knots: Number(payload.speed_knots),
          severity: sev,
          reason,
          timestamp: payload.timestamp,
          created_at: new Date().toISOString()
        });
      }
      selectedVesselId = payload.vessel_id;
      updateConnectionBadge('offline');
      renderAll();
      showToast(`Offline simulation applied for ${payload.vessel_id}`);
    }
  }

  // POST /api/reset -> resets alerts
  async function resetAlerts() {
    try {
      await fetchWithTimeout(`${API_BASE_URL}/api/reset`, { method: 'POST' });
      alerts = [];
      vessels = [];
      vesselTrails.clear();
      selectedVesselId = null;
      showToast('Backend alerts reset.');
      await syncLiveState();
    } catch (_err) {
      alerts = [];
      vesselTrails.clear();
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
      const intersect = ((yi > lng) !== (yj > lng)) &&
        (lat < (xj - xi) * (lng - yi) / ((yj - yi) || 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function getPolygonCentroid(polygon) {
    if (!Array.isArray(polygon) || !polygon.length) return { lat: AGADIR_CENTER.lat, lng: AGADIR_CENTER.lng };
    const lat = polygon.reduce((s, pt) => s + Number(pt[0]), 0) / polygon.length;
    const lng = polygon.reduce((s, pt) => s + Number(pt[1]), 0) / polygon.length;
    return { lat, lng };
  }

  // --- Canvas Maritime Chart Renderer ---
  const canvas = byId('marine-canvas');
  const ctx = canvas ? canvas.getContext('2d') : null;

  function latLngToXY(lat, lng) {
    const scale = BASE_SCALE * zoomFactor;
    const cx = (canvas ? canvas.width : 0) / 2 + panX;
    const cy = (canvas ? canvas.height : 0) / 2 + panY;
    const x = cx + (lng - AGADIR_CENTER.lng) * scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180);
    const y = cy - (lat - AGADIR_CENTER.lat) * scale;
    return { x, y };
  }

  function xyToLatLng(x, y) {
    const scale = BASE_SCALE * zoomFactor;
    const cx = (canvas ? canvas.width : 0) / 2 + panX;
    const cy = (canvas ? canvas.height : 0) / 2 + panY;
    const lat = AGADIR_CENTER.lat - (y - cy) / scale;
    const lng = AGADIR_CENTER.lng + (x - cx) / (scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180));
    return { lat, lng };
  }

  function drawMap() {
    if (!canvas || !ctx) return;
    const parent = canvas.parentElement;
    if (parent) {
      const rect = parent.getBoundingClientRect();
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
        canvas.width = w;
        canvas.height = h;
      }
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
    const zonesLayer = byId('layer-zones');
    if (!zonesLayer || zonesLayer.checked) {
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

        // Draw zone label at polygon centroid with subtle backdrop to prevent overlap
        const centroid = getPolygonCentroid(z.polygon);
        const labelPos = latLngToXY(centroid.lat, centroid.lng);
        const labelText = String(z.name || z.id || '');
        ctx.font = '600 10px "Geist", sans-serif';
        const textWidth = ctx.measureText(labelText).width;
        const boxX = labelPos.x - textWidth / 2 - 5;
        const boxY = labelPos.y - 8;
        ctx.fillStyle = 'rgba(10, 15, 17, 0.78)';
        ctx.fillRect(boxX, boxY, textWidth + 10, 16);
        ctx.fillStyle = '#DFE3E6';
        ctx.textAlign = 'center';
        ctx.fillText(labelText, labelPos.x, labelPos.y + 3);
        ctx.textAlign = 'left';
      }
    }

    // Vessel Movement Trails
    for (const v of vessels) {
      const trail = vesselTrails.get(v.vessel_id);
      if (!trail || trail.length < 2) continue;
      const sev = normalizeSeverity(v.severity);
      ctx.beginPath();
      trail.forEach((pt, idx) => {
        const p = latLngToXY(pt.lat, pt.lng);
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.strokeStyle = sev === 'critical'
        ? 'rgba(239, 68, 68, 0.65)'
        : sev === 'low'
          ? 'rgba(245, 158, 11, 0.65)'
          : 'rgba(16, 185, 129, 0.5)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Vessels
    const labelsLayer = byId('layer-labels');
    const showLabels = labelsLayer ? labelsLayer.checked : true;
    for (const v of vessels) {
      const sev = normalizeSeverity(v.severity);
      const color = sev === 'critical' ? '#EF4444' : sev === 'low' ? '#F59E0B' : '#10B981';
      const pos = latLngToXY(Number(v.lat), Number(v.lng));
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
        ctx.fillText(String(v.vessel_id || ''), pos.x + 10, pos.y + 4);
      }
    }
  }

  // --- UI Renderers ---
  function renderHUD() {
    const criticalCount = alerts.filter(a => normalizeSeverity(a.severity) === 'critical').length;
    setText('hud-vessels-count', vessels.length);
    setText('hud-critical-count', criticalCount);
    setText('hud-zones-count', zones.length);
    setText('alerts-count-badge', alerts.length);
    setText('kpi-vessels', vessels.length);
    setText('kpi-alerts', alerts.length);
    setText('kpi-critical', criticalCount);
    setText('kpi-zones', zones.length);
  }

  function renderAlertsFeed() {
    const feed = byId('alerts-feed');
    if (!feed) return;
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
            <h3 class="font-title text-title-md text-dark-on-surface">${escapeHtml(a.vessel_id)}</h3>
            <p class="font-mono text-mono-sm text-dark-on-surface-variant tabular-nums">${escapeHtml(a.id)} · ${escapeHtml(a.zone_id)}</p>
          </div>
          <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(a.severity)}">${severityDisplayLabel(a.severity)}</span>
        </header>
        <p class="text-body-sm text-dark-on-surface-variant">${escapeHtml(a.zone_name)} · ${Number(a.speed_knots ?? 0).toFixed(1)} kts</p>
        <p class="text-body-sm text-dark-on-surface/80">${escapeHtml(getAlertReason(a))}</p>
        <div class="flex items-center justify-between gap-gutter-xs pt-gutter-xs border-t border-dark-outline-variant/60 mt-gutter-xs">
          <span class="font-mono text-mono-sm text-dark-primary tabular-nums">${Number(a.lat).toFixed(3)}, ${Number(a.lng).toFixed(3)}</span>
          <button type="button" data-locate-vessel="${escapeHtml(a.vessel_id)}" class="px-gutter-sm py-gutter-xs rounded bg-dark-surface-container-high border border-dark-outline-variant text-dark-on-surface font-label text-label-sm hover:bg-dark-surface-bright">
            Locate
          </button>
        </div>
      </article>
    `).join('');
  }

  function renderInspector() {
    const v = vessels.find(x => x.vessel_id === selectedVesselId);
    const box = byId('vessel-inspector');
    if (!box) return;
    if (!v) { box.hidden = true; return; }
    box.hidden = false;
    setText('insp-vessel-id', v.vessel_id || '--');
    setText('insp-timestamp', v.timestamp || '--');
    setText('insp-speed', `${Number(v.speed_knots ?? 0).toFixed(1)} kts`);
    setText('insp-in-zone', v.in_protected_zone ? 'Yes' : 'No');
    setText('insp-coords', `${Number(v.lat).toFixed(4)}, ${Number(v.lng).toFixed(4)}`);
    setText('insp-zone-id', v.zone_id || 'Outside protected zones');
    setText('insp-reason', getAlertReason(v));

    const badge = byId('insp-severity-badge');
    if (badge) {
      badge.textContent = severityDisplayLabel(v.severity);
      badge.className = `px-gutter-xs py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(v.severity)}`;
    }
  }

  function renderZonesGrid() {
    const grid = byId('zones-grid');
    if (!grid) return;
    grid.innerHTML = zones.map(z => `
      <article class="bg-dark-surface-container border border-dark-outline-variant rounded-lg p-gutter-lg flex flex-col gap-gutter-sm">
        <div class="flex items-start justify-between gap-gutter-sm">
          <div>
            <span class="font-mono text-mono-sm text-dark-primary">${escapeHtml(z.id)}</span>
            <h2 class="font-headline text-title-md text-dark-on-surface mt-0.5">${escapeHtml(z.name)}</h2>
          </div>
          <span class="px-gutter-sm py-0.5 rounded-sm bg-dark-surface-container-high font-mono text-mono-sm text-dark-on-surface-variant">${escapeHtml(z.coordinate_order || 'lat,lng')}</span>
        </div>
        <p class="text-body-sm text-dark-on-surface-variant"><strong class="text-dark-on-surface">Species:</strong> ${formatSpecies(z.species_protected)}</p>
        <div class="font-mono text-mono-sm text-dark-on-surface-variant tabular-nums">
          Window: ${escapeHtml(z.active_from)} to ${escapeHtml(z.active_to)}
        </div>
        <div class="font-mono text-mono-sm text-dark-on-surface tabular-nums">
          Max Speed: ${escapeHtml(z.max_speed_knots)} kts
        </div>
        <div class="pt-gutter-sm border-t border-dark-outline-variant flex justify-end">
          <button type="button" data-locate-zone="${escapeHtml(z.id)}" class="px-gutter-sm py-gutter-xs rounded bg-dark-surface-container-high border border-dark-outline-variant text-dark-on-surface font-label text-label-sm hover:bg-dark-surface-bright">
            Locate on Map
          </button>
        </div>
      </article>
    `).join('');
  }

  function renderTables() {
    const vesselsBody = byId('vessels-table-body');
    if (vesselsBody) {
      vesselsBody.innerHTML = vessels.map(v => `
        <tr class="hover:bg-dark-surface-container-high/50">
          <td class="px-gutter-lg py-gutter-md text-dark-on-surface font-semibold">${escapeHtml(v.vessel_id)}</td>
          <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(v.lat).toFixed(4)}, ${Number(v.lng).toFixed(4)}</td>
          <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(v.speed_knots ?? 0).toFixed(1)}</td>
          <td class="px-gutter-lg py-gutter-md">${v.in_protected_zone ? 'true' : 'false'}</td>
          <td class="px-gutter-lg py-gutter-md text-dark-primary">${escapeHtml(v.zone_id || '--')}</td>
          <td class="px-gutter-lg py-gutter-md">
            <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(v.severity)}">${severityDisplayLabel(v.severity)}</span>
          </td>
          <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant tabular-nums">${escapeHtml(v.timestamp || '--')}</td>
        </tr>
      `).join('');
    }

    const historyBody = byId('alerts-history-body');
    if (historyBody) {
      const searchEl = byId('history-search');
      const sevEl = byId('history-severity-filter');
      const q = (searchEl ? searchEl.value : '').trim().toLowerCase();
      const sevFilter = sevEl ? sevEl.value : 'all';

      const filteredAlerts = alerts.filter(a => {
        const matchSev = sevFilter === 'all' || normalizeSeverity(a.severity) === sevFilter;
        const matchText = !q ||
          String(a.vessel_id || '').toLowerCase().includes(q) ||
          String(a.zone_name || '').toLowerCase().includes(q);
        return matchSev && matchText;
      });

      historyBody.innerHTML = filteredAlerts.map(a => `
        <tr class="hover:bg-dark-surface-container-high/50">
          <td class="px-gutter-lg py-gutter-md text-dark-primary">${escapeHtml(a.id)}</td>
          <td class="px-gutter-lg py-gutter-md text-dark-on-surface">${escapeHtml(a.vessel_id)}</td>
          <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant">${escapeHtml(a.zone_name)}</td>
          <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(a.lat).toFixed(4)}, ${Number(a.lng).toFixed(4)}</td>
          <td class="px-gutter-lg py-gutter-md tabular-nums">${Number(a.speed_knots ?? 0).toFixed(1)}</td>
          <td class="px-gutter-lg py-gutter-md">
            <span class="px-gutter-sm py-0.5 rounded-sm font-label text-label-sm ${severityBadgeClass(a.severity)}">${severityDisplayLabel(a.severity)}</span>
          </td>
          <td class="px-gutter-lg py-gutter-md text-dark-on-surface-variant tabular-nums">${escapeHtml(a.created_at || a.timestamp || '--')}</td>
        </tr>
      `).join('');
    }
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
    const viewMap = byId('view-map');
    const viewZones = byId('view-zones');
    const viewHistory = byId('view-history');
    if (viewMap) viewMap.hidden = tab !== 'map';
    if (viewZones) viewZones.hidden = tab !== 'zones';
    if (viewHistory) viewHistory.hidden = tab !== 'history';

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
    const scale = BASE_SCALE * zoomFactor;
    panX = -(lng - AGADIR_CENTER.lng) * scale * Math.cos(AGADIR_CENTER.lat * Math.PI / 180);
    panY = (lat - AGADIR_CENTER.lat) * scale;
    drawMap();
  }

  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  const pollingBtn = byId('polling-toggle-btn');
  if (pollingBtn) {
    pollingBtn.addEventListener('click', () => {
      pollingEnabled = !pollingEnabled;
      setText('polling-icon', pollingEnabled ? 'pause' : 'play_arrow');
      setText('polling-label', pollingEnabled ? 'LIVE (2.5s)' : 'PAUSED');
    });
  }

  const refreshBtn = byId('refresh-now-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      await loadZones();
      await syncLiveState();
      showToast('Synchronized with backend.');
    });
  }

  const resetBtn = byId('reset-alerts-btn');
  if (resetBtn) resetBtn.addEventListener('click', resetAlerts);

  const layerZones = byId('layer-zones');
  if (layerZones) layerZones.addEventListener('change', drawMap);

  const layerLabels = byId('layer-labels');
  if (layerLabels) layerLabels.addEventListener('change', drawMap);

  const zoomInBtn = byId('zoom-in-btn');
  if (zoomInBtn) zoomInBtn.addEventListener('click', () => { zoomFactor = Math.min(3.5, zoomFactor * 1.25); drawMap(); });

  const zoomOutBtn = byId('zoom-out-btn');
  if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => { zoomFactor = Math.max(0.5, zoomFactor / 1.25); drawMap(); });

  const zoomResetBtn = byId('zoom-reset-btn');
  if (zoomResetBtn) zoomResetBtn.addEventListener('click', () => { panX = 0; panY = 0; zoomFactor = 1.0; drawMap(); });

  const closeInspectorBtn = byId('close-inspector-btn');
  if (closeInspectorBtn) {
    closeInspectorBtn.addEventListener('click', () => {
      selectedVesselId = null;
      renderInspector();
      drawMap();
    });
  }

  const closeZpBtn = byId('close-zp-btn');
  if (closeZpBtn) {
    closeZpBtn.addEventListener('click', () => {
      const zp = byId('zone-popover');
      if (zp) zp.hidden = true;
    });
  }

  // Drag-to-pan & wheel zoom
  if (canvas) {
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
      zoomFactor = Math.max(0.5, Math.min(3.5, zoomFactor * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
      drawMap();
    }, { passive: false });

    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const ll = xyToLatLng(e.clientX - rect.left, e.clientY - rect.top);
      setText('cursor-coords', `${ll.lat.toFixed(4)}, ${ll.lng.toFixed(4)}`);
    });

    canvas.addEventListener('click', (e) => {
      if (dragMoved) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      const ll = xyToLatLng(x, y);

      const hitVessel = vessels.find(v => Math.hypot((v._screenX || 0) - x, (v._screenY || 0) - y) < 16);
      if (hitVessel) {
        selectedVesselId = hitVessel.vessel_id;
        const zp = byId('zone-popover');
        if (zp) zp.hidden = true;
        renderInspector();
        drawMap();
        return;
      }

      const hitZone = zones.find(z => isDateActiveForZone(z, new Date().toISOString()) && pointInPolygon(ll.lat, ll.lng, z.polygon));
      const zp = byId('zone-popover');
      if (zp) {
        if (hitZone) {
          setText('zp-name', hitZone.name || hitZone.id);
          setText('zp-id', hitZone.id || '');
          setText('zp-species', `Species: ${Array.isArray(hitZone.species_protected) ? hitZone.species_protected.join(', ') : (hitZone.species_protected || '--')}`);
          setText('zp-window', `Active: ${hitZone.active_from} to ${hitZone.active_to}`);
          setText('zp-speed', `Max Speed: ${hitZone.max_speed_knots} kts`);
          zp.style.left = Math.min(Math.max(16, x + 12), Math.max(16, canvas.width - 304)) + 'px';
          zp.style.top = Math.min(Math.max(16, y + 12), Math.max(16, canvas.height - 160)) + 'px';
          zp.hidden = false;
        } else {
          zp.hidden = true;
        }
      }
    });
  }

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
  const exportGeoBtn = byId('export-geojson-btn');
  if (exportGeoBtn) {
    exportGeoBtn.addEventListener('click', () => {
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
      setText('geojson-output', JSON.stringify(featureCollection, null, 2));
      const box = byId('geojson-preview-box');
      if (box) box.hidden = false;
    });
  }

  const closeGeoBtn = byId('close-geojson-btn');
  if (closeGeoBtn) {
    closeGeoBtn.addEventListener('click', () => {
      const box = byId('geojson-preview-box');
      if (box) box.hidden = true;
    });
  }

  // Locate buttons
  document.body.addEventListener('click', (e) => {
    const vBtn = e.target.closest('[data-locate-vessel]');
    if (vBtn) {
      const v = vessels.find(x => x.vessel_id === vBtn.dataset.locateVessel);
      if (v) {
        switchTab('map');
        selectedVesselId = v.vessel_id;
        renderInspector();
        focusLatLng(Number(v.lat), Number(v.lng), 1.35);
      }
    }
    const zBtn = e.target.closest('[data-locate-zone]');
    if (zBtn) {
      const z = zones.find(x => x.id === zBtn.dataset.locateZone);
      if (z && Array.isArray(z.polygon) && z.polygon.length) {
        const centroid = getPolygonCentroid(z.polygon);
        switchTab('map');
        focusLatLng(centroid.lat, centroid.lng, 1.35);
      }
    }
  });

  // Simulation Modal (POST /api/tracking) — Aligned with the 5 French Agadir zones
  const simModal = byId('sim-tracking-modal');
  const openSimBtn = byId('open-sim-modal-btn');
  if (openSimBtn && simModal) openSimBtn.addEventListener('click', () => simModal.showModal());

  const closeSimBtn = byId('close-sim-modal-btn');
  if (closeSimBtn && simModal) closeSimBtn.addEventListener('click', () => simModal.close());

  document.querySelectorAll('.sim-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      const vEl = byId('sim-vessel-id');
      const latEl = byId('sim-lat');
      const lngEl = byId('sim-lng');
      const spdEl = byId('sim-speed');
      if (!vEl || !latEl || !lngEl || !spdEl) return;

      if (p === 'cap-ghir') {
        vEl.value = 'VSL-MA-204';
        latEl.value = '30.6020';
        lngEl.value = '-9.8850';
        spdEl.value = '3.2';
      } else if (p === 'agadir-bay') {
        vEl.value = 'VSL-ES-089';
        latEl.value = '30.3950';
        lngEl.value = '-9.6850';
        spdEl.value = '6.2';
      } else {
        vEl.value = 'VSL-MA-901';
        latEl.value = '30.4450';
        lngEl.value = '-9.9600';
        spdEl.value = '11.4';
      }
    });
  });

  const simForm = byId('sim-tracking-form');
  if (simForm) {
    simForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const vEl = byId('sim-vessel-id');
      const latEl = byId('sim-lat');
      const lngEl = byId('sim-lng');
      const spdEl = byId('sim-speed');
      if (!vEl || !latEl || !lngEl || !spdEl) return;

      const payload = {
        vessel_id: vEl.value.trim(),
        lat: Number(latEl.value),
        lng: Number(lngEl.value),
        speed_knots: Number(spdEl.value),
        timestamp: new Date().toISOString()
      };
      if (simModal) simModal.close();
      await sendTrackingPoint(payload);
    });
  }

  const historySearch = byId('history-search');
  if (historySearch) historySearch.addEventListener('input', renderTables);

  const historySevFilter = byId('history-severity-filter');
  if (historySevFilter) historySevFilter.addEventListener('change', renderTables);

  // --- Initialization & Light Polling ---
  function updateClock() {
    setText('utc-clock', new Date().toISOString().slice(11, 19) + ' UTC');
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