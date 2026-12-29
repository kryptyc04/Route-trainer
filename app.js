(function () {
  const LS_LEARNED = 'wcrt_v5_learned';
  const LS_STOP_NOTES = 'wcrt_v5_stop_notes';
  const LS_JOURNAL = 'wcrt_v5_journal';
  const LS_HAZARDS = 'wcrt_v5_hazards';
  const LS_THEME = 'wcrt_v5_theme';
  const LS_BASEMAP = 'wcrt_v5_basemap';

  const stopNameRegistry = new Map();

  const state = {
    selectedRoute: '51',
    dir: 'outbound',
    stopFilter: 'all',
    showNumbers: 'auto',
    x51Mode: 'full',
    basemap: localStorage.getItem(LS_BASEMAP) || 'dark',
    syncStatus: 'idle',
    syncMessage: '',
    osmCache: null,
    learned: loadJSON(LS_LEARNED, {}),
    stopNotes: loadJSON(LS_STOP_NOTES, {}),
    journal: loadJSON(LS_JOURNAL, []),
    hazards: loadJSON(LS_HAZARDS, []),
    gpsActive: false,
    gpsWatchId: null,
    lastGps: null,
    fcIdx: 0,
    fcFilter: 'ALL',
    fcFlipped: false,
    quizIdx: 0,
    quizScore: 0,
    quizAnswered: false
  };

  function loadJSON(k, fb) {
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fb; } catch { return fb; }
  }
  function saveJSON(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  }

  function hasLatLon(s) {
    return Boolean(s && typeof s.lat === 'number' && typeof s.lon === 'number' && isFinite(s.lat) && isFinite(s.lon));
  }

  function toast(msg, ms = 2600) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), ms);
  }

  function escHtml(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
  }

  function stopKey(ref, s) {
    const k = s.atco ? `${ref}_atco_${s.atco}` : `${ref}_nm_${window.OsmSync.normName(s.name).replace(/\s+/g, '_')}`;
    stopNameRegistry.set(k, s.name);
    return k;
  }

  function cacheStats(cache) {
    let dirsWithSegs = 0, osmExact = 0, osmShared = 0, osrmSnapped = 0, gpsStops = 0, totalStops = 0;
    if (!cache || !cache.routes) return { dirsWithSegs, osmExact, osmShared, osrmSnapped, gpsStops, totalStops };
    for (const ref of window.ROUTE_ORDER) {
      for (const dir of ['outbound', 'inbound']) {
        const r = cache.routes[ref] && cache.routes[ref][dir];
        if (!r) continue;
        if (r.segments && r.segments.length) dirsWithSegs++;
        if (r.geometrySource === 'osm') osmExact++;
        else if (r.geometrySource === 'osm_shared') osmShared++;
        else if (r.geometrySource === 'osrm') osrmSnapped++;
        const stList = r.stops || [];
        totalStops += stList.length;
        gpsStops += stList.filter(hasLatLon).length;
      }
    }
    return { dirsWithSegs, osmExact, osmShared, osrmSnapped, gpsStops, totalStops };
  }

  function getRoutePayload(ref, dir) {
    const fb = window.ROUTES_FALLBACK[ref];
    const cached = state.osmCache && state.osmCache.routes && state.osmCache.routes[ref] && state.osmCache.routes[ref][dir];
    const hasCachedStops = cached && Array.isArray(cached.stops) && cached.stops.length >= 2;
    const hasLiveSegs = cached && Array.isArray(cached.segments) && cached.segments.length > 0;
    if (hasCachedStops || hasLiveSegs) {
      const stops = hasCachedStops ? cached.stops : (fb[dir] || []).map(s => ({ ...s }));
      const segments = hasLiveSegs ? cached.segments : [];
      const gpsCount = stops.filter(hasLatLon).length;
      const src = cached.geometrySource || 'none';
      return {
        ref, dir, color: fb.color, stops, segments,
        source: (src === 'osm' || src === 'osm_shared' || src === 'osrm') ? src : 'none',
        stopSource: cached.stopSource || 'none',
        relId: cached.relId || null,
        gpsCount,
        hasCoords: gpsCount > 0,
        complete: cached.stopSource === 'osm_rel' ? true : Boolean(fb[dir + 'Complete'])
      };
    }
    return {
      ref, dir, color: fb.color,
      stops: (fb[dir] || []).map(s => ({ ...s })),
      segments: [], source: 'fallback', stopSource: 'none', relId: null,
      gpsCount: 0, hasCoords: false, complete: Boolean(fb[dir + 'Complete'])
    };
  }

  function ensureVisibleSelection() {
    if (!state.osmCache || state.selectedRoute === 'ALL') return;
    const cur = getRoutePayload(state.selectedRoute, state.dir);
    if ((cur.segments && cur.segments.length) || cur.hasCoords) return;
    const cs = cacheStats(state.osmCache);
    if (cs.dirsWithSegs > 0 || cs.gpsStops > 0) state.selectedRoute = 'ALL';
  }

  function activeRouteRefs() {
    return state.selectedRoute === 'ALL' ? window.ROUTE_ORDER.slice() : [state.selectedRoute];
  }

  function applyTheme(t) {
    document.documentElement.classList.toggle('light', t === 'light');
    localStorage.setItem(LS_THEME, t);
    const btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = t === 'light' ? '🌙' : '☀️';
  }

  let map = null;
  let baseLayers = {};
  let activeBaseLayerGroup = null;
  let routeLayer = null;
  let stopLayer = null;
  let hazardLayer = null;
  let gpsMarker = null;

  function initMap() {
    if (!window.L) {
      document.getElementById('map').innerHTML =
        '<div style="padding:28px 18px;text-align:center;color:#94a3b8;">Map library could not load (check connection once to cache Leaflet).<br>Full stop lists, flashcards, quiz &amp; notes still work below!</div>';
      return;
    }
    map = L.map('map', { zoomControl: true, preferCanvas: true }).setView([52.535, -1.93], 12);
    routeLayer = L.layerGroup().addTo(map);
    stopLayer = L.layerGroup().addTo(map);
    hazardLayer = L.layerGroup().addTo(map);

    const osmDark = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, className: 'osm-base-layer',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    });
    const osmLight = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    });
    const esriSat = L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, attribution: 'Tiles &copy; Esri'
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, opacity: 0.85
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, opacity: 0.9
      })
    ]);
    const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17, attribution: '&copy; OpenStreetMap &middot; OpenTopoMap'
    });

    baseLayers = { dark: osmDark, light: osmLight, sat: esriSat, topo };
    setBasemap(state.basemap);
    map.on('zoomend', () => renderStopMarkersOnly());
  }

  function setBasemap(key) {
    if (!map || !baseLayers[key]) return;
    state.basemap = key;
    localStorage.setItem(LS_BASEMAP, key);
    if (activeBaseLayerGroup) map.removeLayer(activeBaseLayerGroup);
    activeBaseLayerGroup = baseLayers[key];
    activeBaseLayerGroup.addTo(map);
    const shell = document.getElementById('mapShell');
    if (shell) shell.classList.toggle('map-dark-tiles', key === 'dark');
    document.querySelectorAll('.bm-btn').forEach(b => b.classList.toggle('active', b.dataset.bm === key));
  }

  function renderMapRoutesAndStops(shouldFit = false) {
    if (!map || !routeLayer) return;
    routeLayer.clearLayers();
    hazardLayer.clearLayers();

    const refs = activeRouteRefs();
    const boundsPts = [];

    for (const ref of refs) {
      const p = getRoutePayload(ref, state.dir);
      if (p.segments && p.segments.length) {
        for (const seg of p.segments) {
          L.polyline(seg, {
            color: state.basemap === 'light' ? '#ffffff' : '#020617',
            weight: refs.length === 1 ? 8 : 6, opacity: 0.72,
            lineCap: 'round', lineJoin: 'round', interactive: false
          }).addTo(routeLayer);
          L.polyline(seg, {
            color: p.color,
            weight: refs.length === 1 ? 4.5 : 3.2, opacity: 0.95,
            lineCap: 'round', lineJoin: 'round', interactive: false
          }).addTo(routeLayer);
          for (let i = 0; i < seg.length; i += Math.max(1, Math.floor(seg.length / 30))) {
            boundsPts.push(seg[i]);
          }
        }
      } else if (p.hasCoords) {
        for (const s of p.stops) if (hasLatLon(s)) boundsPts.push([s.lat, s.lon]);
      }
    }

    for (const h of state.hazards) {
      if (state.selectedRoute !== 'ALL' && h.route !== state.selectedRoute && h.route !== 'ALL') continue;
      const mk = L.marker([h.lat, h.lon], {
        icon: L.divIcon({ className: '', html: '<div class="hazard-pin" style="width:24px;height:24px;">!</div>', iconSize: [24, 24], iconAnchor: [12, 12] })
      }).addTo(hazardLayer);
      const wrap = document.createElement('div');
      wrap.innerHTML =
        `<div class="pop-title">⚠️ ${escHtml(h.title)}</div>` +
        `<div class="pop-meta"><span class="pop-badge">${escHtml(h.route)}</span> ${new Date(h.ts).toLocaleDateString()}</div>` +
        `<div>${escHtml(h.note || '')}</div>` +
        `<div class="pop-actions">` +
        `<a class="pop-btn" target="_blank" rel="noopener" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${h.lat},${h.lon}">Street View</a>` +
        `<button class="pop-btn" data-act="del-hz">Delete</button>` +
        `</div>`;
      wrap.querySelector('[data-act="del-hz"]').addEventListener('click', () => {
        state.hazards = state.hazards.filter(x => x.id !== h.id);
        saveJSON(LS_HAZARDS, state.hazards);
        renderMapRoutesAndStops(false);
        renderNotes();
        toast('Pin deleted.');
      });
      mk.bindPopup(wrap);
    }

    renderStopMarkersOnly();
    if (shouldFit && boundsPts.length >= 2) {
      map.fitBounds(L.latLngBounds(boundsPts), { padding: [36, 36] });
    }
    updateMapBannerAndInfo();
  }

  function renderStopMarkersOnly() {
    if (!map || !stopLayer) return;
    stopLayer.clearLayers();
    const zoom = map.getZoom();
    const refs = activeRouteRefs();
    const multi = refs.length > 1;
    const showNumMode = state.showNumbers === 'always' || (!multi && zoom >= 14);

    for (const ref of refs) {
      const p = getRoutePayload(ref, state.dir);
      if (!p.hasCoords) continue;

      p.stops.forEach((s, idx) => {
        if (!hasLatLon(s)) return;
        const key = stopKey(ref, s);
        const isLearned = Boolean(state.learned[key]);
        if (state.stopFilter === 'timing' && !s.timing) return;
        if (state.stopFilter === 'unlearned' && isLearned) return;

        const isEnd = (idx === 0 || idx === p.stops.length - 1);
        const useNumber = !multi && (isEnd || showNumMode || (s.timing && zoom >= 12));

        let marker;
        if (useNumber) {
          const sz = isEnd ? 26 : (s.timing ? 22 : 20);
          marker = L.marker([s.lat, s.lon], {
            zIndexOffset: isEnd ? 400 : (s.timing ? 200 : 50),
            icon: L.divIcon({
              className: '',
              html: `<div class="stop-pin-num ${s.timing ? 'timing' : ''} ${isLearned ? 'learned' : ''}" style="width:${sz}px;height:${sz}px;background:${p.color};">${idx + 1}</div>`,
              iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2]
            })
          });
        } else {
          const sz = multi ? (s.timing ? 11 : 7) : (s.timing ? 13 : 10);
          marker = L.marker([s.lat, s.lon], {
            zIndexOffset: s.timing ? 120 : 20,
            icon: L.divIcon({
              className: '',
              html: `<div class="stop-pin-dot ${isLearned ? 'learned' : ''}" style="width:${sz}px;height:${sz}px;background:${p.color};"></div>`,
              iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2]
            })
          });
        }

        marker.bindPopup(() => {
          const curLearned = Boolean(state.learned[key]);
          const noteTxt = state.stopNotes[key] || '';
          const btUrl = s.atco
            ? `https://bustimes.org/stops/${encodeURIComponent(s.atco)}`
            : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.name + ' bus stop ' + s.lat + ',' + s.lon)}`;
          const svUrl = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${s.lat},${s.lon}`;

          const wrap = document.createElement('div');
          wrap.innerHTML =
            `<div class="pop-title">${escHtml(s.name)}</div>` +
            `<div class="pop-meta">` +
              `<span class="pop-badge" style="background:${p.color};color:#fff;border-color:transparent;">${ref}</span>` +
              `<span class="pop-badge">Stop ${idx + 1} of ${p.stops.length}</span>` +
              `${s.stand ? `<span class="pop-badge">Stand/Stop ${escHtml(s.stand)}</span>` : ''}` +
              `${s.timing ? `<span class="pop-badge timing">Timing</span>` : ''}` +
            `</div>` +
            `${s.street ? `<div style="font-size:11.5px;color:var(--muted);margin-bottom:4px;">On: ${escHtml(s.street)}</div>` : ''}` +
            `${s.atco ? `<div style="font-size:11px;color:var(--muted);margin-bottom:4px;">ATCO: <code>${escHtml(s.atco)}</code></div>` : ''}` +
            `${noteTxt ? `<div style="font-size:12px;color:#fbbf24;margin:5px 0;">📝 ${escHtml(noteTxt)}</div>` : ''}` +
            `<div class="pop-actions">` +
              `<button class="pop-btn ${curLearned ? 'ok' : 'primary'}" data-act="learn">${curLearned ? '✓ Learned' : 'Mark Learned'}</button>` +
              `<button class="pop-btn" data-act="note">📝 Note</button>` +
              `<a class="pop-btn" target="_blank" rel="noopener" href="${svUrl}">Street View</a>` +
              `<a class="pop-btn" target="_blank" rel="noopener" href="${btUrl}">${s.atco ? 'Live Times' : 'Maps'}</a>` +
            `</div>`;
          wrap.querySelector('[data-act="learn"]').addEventListener('click', () => toggleLearn(key));
          wrap.querySelector('[data-act="note"]').addEventListener('click', () => openStopNoteModal(key, s.name));
          return wrap;
        });

        marker.addTo(stopLayer);
      });
    }
  }

  function updateMapBannerAndInfo() {
    const syncPill = document.getElementById('syncPill');
    const syncText = document.getElementById('syncPillText');
    const banner = document.getElementById('mapBanner');
    const infoBox = document.getElementById('mapInfoBox');
    const x51Row = document.getElementById('x51ToggleRow');
    if (x51Row) x51Row.classList.remove('show');

    const refs = activeRouteRefs();
    let totalStops = 0, learnedStops = 0, gpsStops = 0, osmExact = 0, osmShared = 0, osrmSnapped = 0;
    for (const ref of refs) {
      const p = getRoutePayload(ref, state.dir);
      totalStops += p.stops.length;
      gpsStops += p.gpsCount;
      if (p.source === 'osm') osmExact++;
      if (p.source === 'osm_shared') osmShared++;
      if (p.source === 'osrm') osrmSnapped++;
      for (const s of p.stops) if (state.learned[stopKey(ref, s)]) learnedStops++;
    }
    const pct = totalStops ? Math.round((learnedStops / totalStops) * 100) : 0;
    document.getElementById('progressStat').innerHTML = `<strong>${learnedStops} / ${totalStops}</strong> stops learned (${pct}%)`;

    const totalLines = osmExact + osmShared + osrmSnapped;
    syncPill.classList.remove('live', 'syncing', 'err');
    if (state.syncStatus === 'syncing') {
      syncPill.classList.add('syncing');
      syncText.textContent = state.syncMessage || 'Syncing OSM…';
    } else if (totalLines === refs.length && refs.length > 0 && gpsStops > 0) {
      syncPill.classList.add('live');
      const kind = refs.length === 1
        ? (osrmSnapped > 0 ? 'OSRM Road' : (osmShared > 0 ? 'OSM Shared' : 'OSM Exact'))
        : 'OSM + OSRM';
      syncText.textContent = `${kind} · ${gpsStops}/${totalStops} GPS stops`;
    } else if (totalLines > 0) {
      syncPill.classList.add('live');
      syncText.textContent = `${totalLines}/${refs.length} roads · ${gpsStops}/${totalStops} GPS stops`;
    } else if (state.syncStatus === 'err') {
      syncPill.classList.add('err');
      syncText.textContent = 'Sync failed · Tap to retry';
    } else {
      syncText.textContent = 'Tap to sync live OSM roads';
    }

    if (state.gpsActive && state.lastGps) {
      const nearest = findNearestStop(state.lastGps.lat, state.lastGps.lon);
      if (nearest) {
        banner.classList.remove('hidden');
        banner.innerHTML =
          `<div>📍 <strong>${nearest.ref} #${nearest.idx + 1}:</strong> ${escHtml(nearest.stop.name)}` +
          `${nearest.stop.stand ? ` (${escHtml(nearest.stop.stand)})` : ''} · <strong>${Math.round(nearest.dist)}m</strong></div>` +
          `<button class="mini-btn ghost" id="bannerZoomBtn">Zoom</button>`;
        document.getElementById('bannerZoomBtn').onclick = () => { if (map) map.setView([nearest.stop.lat, nearest.stop.lon], 16); };
      } else {
        banner.classList.add('hidden');
      }
    } else if (totalLines === 0) {
      banner.classList.remove('hidden');
      if (state.syncStatus === 'syncing') {
        banner.innerHTML = `<div>⏳ ${escHtml(state.syncMessage || 'Fetching road lines & real NaPTAN bus stops…')}</div>`;
      } else if (state.syncStatus === 'err') {
        banner.innerHTML =
          `<div>⚠️ <strong>${escHtml(state.syncMessage || 'Sync failed')}</strong></div>` +
          `<button class="mini-btn" id="bannerSyncBtn">Retry</button>`;
        document.getElementById('bannerSyncBtn').onclick = () => runSync(true);
      } else {
        banner.innerHTML =
          `<div>Tap <strong>Sync</strong> to load exact road lines &amp; real GPS bus stop pins from OpenStreetMap.</div>` +
          `<button class="mini-btn" id="bannerSyncBtn">Sync</button>`;
        document.getElementById('bannerSyncBtn').onclick = () => runSync(true);
      }
    } else {
      banner.classList.add('hidden');
    }

    if (refs.length === 1) {
      const ref = refs[0], fb = window.ROUTES_FALLBACK[ref], p = getRoutePayload(ref, state.dir);
      const srcLabel = p.source === 'osm'
        ? `OSM road ways${p.relId ? ` (rel/${p.relId})` : ''}`
        : (p.source === 'osm_shared'
          ? `Shared OSM road line${p.relId ? ` (rel/${p.relId})` : ''}`
          : (p.source === 'osrm' ? 'OSRM road-snapped line via real NaPTAN stops' : 'Offline stop list backup'));
      const stopLabel = p.stopSource === 'osm_rel'
        ? `${p.gpsCount}/${p.stops.length} OSM relation stops`
        : `${p.gpsCount}/${p.stops.length} stops matched in route order`;
      infoBox.innerHTML =
        `<strong>${ref} · ${escHtml(fb.title)}</strong> (${state.dir === 'outbound' ? 'Outbound from B\'ham' : 'Inbound to B\'ham'})<br>` +
        `Via: ${escHtml(fb.via)}<br>` +
        `Termini: <strong>${escHtml(fb.bhamStop)}</strong> ↔ <strong>${escHtml(fb.outerTerminus)}</strong> · ${escHtml(fb.journeyTime)}<br>` +
        `Line: <strong>${escHtml(srcLabel)}</strong> · Stops: <strong>${escHtml(stopLabel)}</strong>.`;
    } else {
      infoBox.innerHTML =
        `<strong>All 6 Walsall City Routes</strong> (51, X51, 936, 937, 997, 998) — ${state.dir === 'outbound' ? 'Outbound' : 'Inbound'}.<br>` +
        `Loaded: <strong>${gpsStops}/${totalStops} GPS bus stops</strong> across ${osmExact} OSM + ${osmShared} shared OSM + ${osrmSnapped} OSRM road lines.`;
    }
  }

  function findNearestStop(lat, lon) {
    let best = null;
    for (const ref of activeRouteRefs()) {
      const p = getRoutePayload(ref, state.dir);
      if (!p.hasCoords) continue;
      p.stops.forEach((s, idx) => {
        if (!hasLatLon(s)) return;
        const d = window.OsmSync.haversineM(lat, lon, s.lat, s.lon);
        if (!best || d < best.dist) best = { ref, stop: s, idx, dist: d };
      });
    }
    return best;
  }

  function renderRoutePills() {
    const html = ['ALL', ...window.ROUTE_ORDER].map(ref => {
      const isAll = ref === 'ALL';
      const label = isAll ? 'All 6' : ref;
      const color = isAll ? '#e11d48' : window.ROUTES_FALLBACK[ref].color;
      const active = state.selectedRoute === ref;
      return `<button class="route-pill ${active ? 'active' : ''}" data-ref="${ref}" style="${active ? `background:${color};` : ''}">${label}</button>`;
    }).join('');
    document.querySelectorAll('.route-pills-slot').forEach(slot => {
      slot.innerHTML = html;
      slot.querySelectorAll('.route-pill').forEach(btn => {
        btn.addEventListener('click', () => {
          state.selectedRoute = btn.dataset.ref;
          renderAll(true);
        });
      });
    });
  }

  function toggleLearn(key) {
    if (state.learned[key]) delete state.learned[key];
    else state.learned[key] = true;
    saveJSON(LS_LEARNED, state.learned);
    renderStopMarkersOnly();
    updateMapBannerAndInfo();
    renderStopsList();
  }

  function openStopNoteModal(key, stopName) {
    const existing = state.stopNotes[key] || '';
    openModal(
      `Note: ${stopName}`,
      `<label class="field-label">Landmark / Hazard / Turn Cue</label>
       <textarea id="stNoteVal" class="note-ta" placeholder="e.g. Stay right lane before lights, pedestrians cross blind…">${escHtml(existing)}</textarea>`,
      () => {
        const val = (document.getElementById('stNoteVal').value || '').trim();
        if (val) state.stopNotes[key] = val;
        else delete state.stopNotes[key];
        saveJSON(LS_STOP_NOTES, state.stopNotes);
        renderStopMarkersOnly();
        renderStopsList();
        toast('Stop note saved.');
      }
    );
  }

  function renderStopsList() {
    const q = (document.getElementById('stopSearch').value || '').trim().toLowerCase();
    const listEl = document.getElementById('stopListContainer');
    const progTxt = document.getElementById('stopsProgTxt');
    const progFill = document.getElementById('stopsProgFill');
    const warnEl = document.getElementById('stopsBackupWarn');

    const refs = activeRouteRefs();
    let total = 0, learned = 0, anyMissingGps = false, anyIncomplete = false;
    const frag = document.createDocumentFragment();
    let shownCount = 0;

    for (const ref of refs) {
      const p = getRoutePayload(ref, state.dir);
      if (p.gpsCount < p.stops.length) anyMissingGps = true;
      if (!p.complete) anyIncomplete = true;

      p.stops.forEach((s, idx) => {
        total++;
        const k = stopKey(ref, s);
        const isL = Boolean(state.learned[k]);
        if (isL) learned++;
        const gpsOk = hasLatLon(s);

        if (state.stopFilter === 'timing' && !s.timing) return;
        if (state.stopFilter === 'unlearned' && isL) return;
        if (q && !`${s.name} ${s.stand || ''} ${s.street || ''} ${ref} ${state.stopNotes[k] || ''}`.toLowerCase().includes(q)) return;

        shownCount++;
        const row = document.createElement('div');
        row.className = `stop-row ${isL ? 'learned' : ''}`;
        const note = state.stopNotes[k] || '';
        row.innerHTML =
          `<div class="stop-num" style="background:${p.color};">${idx + 1}</div>` +
          `<div class="stop-body">` +
            `<div class="stop-name">${escHtml(s.name)} ${s.stand ? `<span class="pop-badge">${escHtml(s.stand)}</span>` : ''} ${s.timing ? `<span class="pop-badge timing">Timing</span>` : ''}${!gpsOk && state.osmCache ? ` <span class="pop-badge">No GPS</span>` : ''}</div>` +
            `<div class="stop-sub">${ref} · Stop ${idx + 1}/${p.stops.length}${s.street ? ` · ${escHtml(s.street)}` : ''}${s.atco ? ` · ${escHtml(s.atco)}` : ''}</div>` +
            `${note ? `<div class="stop-note-preview">📝 ${escHtml(note)}</div>` : ''}` +
          `</div>` +
          `<div class="stop-controls">` +
            `${gpsOk ? `<button class="chk-btn" data-act="map" title="Show on map">🗺</button>` : ''}` +
            `<button class="chk-btn" data-act="note" title="Add note">✎</button>` +
            `<button class="chk-btn ${isL ? 'on' : ''}" data-act="learn" title="Mark learned">${isL ? '✓' : ''}</button>` +
          `</div>`;

        const mapBtn = row.querySelector('[data-act="map"]');
        if (mapBtn) {
          mapBtn.addEventListener('click', () => {
            state.selectedRoute = ref;
            switchTab('map');
            renderAll(false);
            setTimeout(() => {
              if (!map) return;
              map.invalidateSize();
              map.setView([s.lat, s.lon], 16);
              renderStopMarkersOnly();
            }, 120);
          });
        }
        row.querySelector('[data-act="note"]').addEventListener('click', () => openStopNoteModal(k, s.name));
        row.querySelector('[data-act="learn"]').addEventListener('click', () => toggleLearn(k));
        frag.appendChild(row);
      });
    }

    const pct = total ? Math.round((learned / total) * 100) : 0;
    progTxt.textContent = `${learned} / ${total} stops learned (${pct}%)`;
    progFill.style.width = `${pct}%`;

    if (anyMissingGps && !state.osmCache) {
      warnEl.style.display = 'block';
      warnEl.innerHTML = anyIncomplete
        ? `Showing built-in offline stops. Tap <strong>Sync Live OSM</strong> on the Map tab to match stops to exact NaPTAN/OSM GPS pins &amp; ATCO codes.`
        : `Showing built-in verified stop list. Tap <strong>Sync Live OSM</strong> on the Map tab to download exact road geometry, GPS coordinates &amp; ATCO codes.`;
    } else if (anyMissingGps && state.osmCache) {
      warnEl.style.display = 'block';
      warnEl.innerHTML = `Some stops tagged <strong>No GPS</strong> didn't match an OSM/NaPTAN stop name automatically. Tap <strong>Copy Debug</strong> on the Install tab to inspect any remaining gaps.`;
    } else {
      warnEl.style.display = 'none';
    }

    listEl.innerHTML = '';
    if (shownCount) listEl.appendChild(frag);
    else listEl.innerHTML = '<div class="info-box" style="text-align:center;">No stops match your current filter.</div>';
  }

  function getFilteredCards() {
    if (state.fcFilter === 'ALL') return window.FLASHCARDS;
    return window.FLASHCARDS.filter(c => c.route === state.fcFilter || c.route === 'ALL');
  }
  function renderFlashcard() {
    const cards = getFilteredCards();
    if (!cards.length) return;
    state.fcIdx = ((state.fcIdx % cards.length) + cards.length) % cards.length;
    const c = cards[state.fcIdx];
    document.getElementById('fcMeta').textContent = `Card ${state.fcIdx + 1} of ${cards.length}`;
    document.getElementById('fcTag').textContent = c.route === 'ALL' ? 'ALL 6 ROUTES' : `ROUTE ${c.route}`;
    document.getElementById('fcQ').textContent = c.q;
    const aEl = document.getElementById('fcA');
    aEl.style.display = state.fcFlipped ? 'block' : 'none';
    aEl.textContent = c.a;
    document.getElementById('fcHint').style.display = state.fcFlipped ? 'none' : 'block';
  }

  function renderQuiz() {
    const q = window.QUIZ_QUESTIONS[state.quizIdx];
    document.getElementById('quizMeta').textContent = `Question ${state.quizIdx + 1} / ${window.QUIZ_QUESTIONS.length} · Score: ${state.quizScore}`;
    document.getElementById('quizQ').textContent = q.q;
    document.getElementById('quizExp').textContent = '';
    document.getElementById('quizOpts').innerHTML = q.opts.map((o, i) =>
      `<button class="quiz-opt" data-idx="${i}">${escHtml(o)}</button>`
    ).join('');
    state.quizAnswered = false;
    document.querySelectorAll('.quiz-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        if (state.quizAnswered) return;
        state.quizAnswered = true;
        const pick = Number(btn.dataset.idx);
        const right = q.ans;
        document.querySelectorAll('.quiz-opt').forEach((b, bi) => {
          if (bi === right) b.classList.add('correct');
          else if (bi === pick) b.classList.add('wrong');
        });
        if (pick === right) state.quizScore++;
        document.getElementById('quizMeta').textContent = `Question ${state.quizIdx + 1} / ${window.QUIZ_QUESTIONS.length} · Score: ${state.quizScore}`;
        document.getElementById('quizExp').innerHTML = `<strong>${pick === right ? 'Correct!' : 'Not quite.'}</strong> ${escHtml(q.exp)}`;
      });
    });
  }

  function renderNotes() {
    const el = document.getElementById('journalList');
    el.innerHTML = '';
    if (!state.journal.length) {
      el.innerHTML = '<div class="info-box">No notes yet. Jot down tough turns, bus gates, traffic pinch points, or blind junctions while learning your routes!</div>';
    } else {
      state.journal.slice().reverse().forEach(n => {
        const div = document.createElement('div');
        div.className = 'note-item';
        div.innerHTML =
          `<div class="note-head"><span><span class="pop-badge">${escHtml(n.route)}</span> ${new Date(n.ts).toLocaleString()}</span><button class="mini-btn ghost">Delete</button></div>` +
          `<div>${escHtml(n.text)}</div>`;
        div.querySelector('button').addEventListener('click', () => {
          state.journal = state.journal.filter(x => x.id !== n.id);
          saveJSON(LS_JOURNAL, state.journal);
          renderNotes();
        });
        el.appendChild(div);
      });
    }
    const hz = document.getElementById('hazardCountTxt');
    if (hz) hz.textContent = `${state.hazards.length} GPS hazard pins saved`;
  }

  function buildDebugText() {
    if (!state.osmCache) return 'No OSM cache yet.';
    const cs = cacheStats(state.osmCache);
    const dbg = state.osmCache.debug || {};
    const lines = [
      `Walsall Trainer Debug v3`,
      `Host: ${state.osmCache.sourceHost || 'unknown'}`,
      `Synced: ${state.osmCache.syncedAt || ''}`,
      `StopPool: ${dbg.stopPoolCount || 0} stops/platforms`,
      `Lines: ${cs.dirsWithSegs}/12 (osm:${cs.osmExact} shared:${cs.osmShared} osrm:${cs.osrmSnapped}) | GPS Stops: ${cs.gpsStops}/${cs.totalStops}`
    ];
    for (const ref of window.ROUTE_ORDER) {
      for (const dir of ['outbound', 'inbound']) {
        const r = state.osmCache.routes && state.osmCache.routes[ref] && state.osmCache.routes[ref][dir];
        if (r) {
          const g = (r.stops || []).filter(hasLatLon).length;
          lines.push(`${ref} ${dir}: rel=${r.relId || 'none'} segs=${(r.segments || []).length} src=${r.geometrySource} gps=${g}/${(r.stops || []).length}`);
        }
      }
    }
    if (dbg.rejectedRels && dbg.rejectedRels.length) {
      lines.push('--- Rejected Relations ---');
      lines.push(...dbg.rejectedRels);
    }
    if (dbg.orderStats && dbg.orderStats.length) {
      lines.push('--- Order Stats ---');
      lines.push(...dbg.orderStats);
    }
    if (dbg.attempts && dbg.attempts.length) {
      lines.push('--- Attempts ---');
      lines.push(...dbg.attempts);
    }
    if (dbg.unmatched && dbg.unmatched.length) {
      lines.push('--- Unmatched Sample ---');
      lines.push(...dbg.unmatched);
    }
    if (dbg.bhamSample && dbg.bhamSample.length) {
      lines.push(`BHAM 320m: ${dbg.bhamSample.join(' | ')}`);
    }
    if (dbg.walsallSample && dbg.walsallSample.length) {
      lines.push(`WALSALL 320m: ${dbg.walsallSample.join(' | ')}`);
    }
    return lines.join('\n');
  }

  function renderCacheStatus() {
    const box = document.getElementById('cacheStatusBox');
    if (!box) return;
    if (!state.osmCache) {
      box.innerHTML = `<strong>Live OSM Cache:</strong> Not synced yet (using built-in verified stop lists).<br>Tap <strong>Sync All 6 Routes Now</strong> on Wi-Fi or 4G to store road lines &amp; real NaPTAN/OSM bus stops permanently on this phone.`;
      return;
    }
    const cs = cacheStats(state.osmCache);
    const ready = cs.dirsWithSegs === 12 && cs.gpsStops > 0;
    const statusHtml = ready
      ? `Ready for offline use ✓`
      : `Partial (${cs.dirsWithSegs}/12 lines, ${cs.gpsStops}/${cs.totalStops} GPS stops)`;
    box.innerHTML =
      `<strong>Live OSM Cache:</strong> ${statusHtml}<br>` +
      `Lines: <strong>${cs.osmExact} OSM</strong> · ${cs.osmShared} shared OSM · ${cs.osrmSnapped} OSRM (of 12)<br>` +
      `Real GPS bus stops matched: <strong>${cs.gpsStops} / ${cs.totalStops}</strong><br>` +
      `Source: <code>${escHtml(state.osmCache.sourceHost || 'OpenStreetMap')}</code> · Synced: ${new Date(state.osmCache.syncedAt).toLocaleString()}` +
      (state.osmCache.osmBase ? `<br>OSM snapshot: ${escHtml(state.osmCache.osmBase)}` : '') +
      `<div style="margin-top:8px;"><button class="mini-btn ghost" id="copyDebugBtn">Copy Debug</button></div>` +
      `<details style="margin-top:6px;"><summary style="cursor:pointer;color:var(--info);font-weight:600;">Sync Debug Details</summary><pre style="white-space:pre-wrap;font-size:10.5px;margin:6px 0 0;color:var(--text);">${escHtml(buildDebugText())}</pre></details>`;

    const cpBtn = document.getElementById('copyDebugBtn');
    if (cpBtn) {
      cpBtn.addEventListener('click', () => {
        const txt = buildDebugText();
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt)
            .then(() => toast('Debug info copied!'))
            .catch(() => prompt('Copy this debug info:', txt));
        } else {
          prompt('Copy this debug info:', txt);
        }
      });
    }
  }

  async function runSync(manual = false) {
    if (state.syncStatus === 'syncing') return;
    state.syncStatus = 'syncing';
    state.syncMessage = 'Connecting to OpenStreetMap…';
    updateMapBannerAndInfo();
    try {
      const data = await window.OsmSync.syncAll(msg => {
        state.syncMessage = msg;
        updateMapBannerAndInfo();
      });
      state.osmCache = data;
      state.syncStatus = 'live';
      state.syncMessage = '';
      ensureVisibleSelection();
      renderAll(true);
      const cs = cacheStats(data);
      toast(`✓ Loaded ${cs.dirsWithSegs}/12 lines & ${cs.gpsStops}/${cs.totalStops} GPS stops`, 4500);
    } catch (err) {
      console.error(err);
      state.syncStatus = 'err';
      state.syncMessage = err.message || 'Could not reach Overpass API';
      updateMapBannerAndInfo();
      if (manual) toast('Sync error: ' + state.syncMessage, 6000);
    }
  }

  function toggleGPS() {
    const btn = document.getElementById('gpsBtn');
    if (!navigator.geolocation) return toast('GPS not available on this device/browser.');
    if (state.gpsActive) {
      navigator.geolocation.clearWatch(state.gpsWatchId);
      state.gpsActive = false; state.gpsWatchId = null;
      btn.classList.remove('active'); btn.textContent = 'My GPS';
      if (gpsMarker && map) { map.removeLayer(gpsMarker); gpsMarker = null; }
      updateMapBannerAndInfo();
      return;
    }
    state.gpsActive = true;
    btn.classList.add('active'); btn.textContent = 'GPS ON';
    toast('GPS live tracking started (requires HTTPS).');
    state.gpsWatchId = navigator.geolocation.watchPosition(
      pos => {
        const { latitude: lat, longitude: lon } = pos.coords;
        state.lastGps = { lat, lon };
        if (map) {
          if (!gpsMarker) {
            gpsMarker = L.marker([lat, lon], {
              zIndexOffset: 800,
              icon: L.divIcon({ className: '', html: '<div class="gps-pulse"></div>', iconSize: [16, 16], iconAnchor: [8, 8] })
            }).addTo(map);
            map.setView([lat, lon], Math.max(map.getZoom(), 15));
          } else gpsMarker.setLatLng([lat, lon]);
        }
        updateMapBannerAndInfo();
      },
      err => {
        toast('GPS error: ' + err.message);
        state.gpsActive = false;
        btn.classList.remove('active'); btn.textContent = 'My GPS';
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  }

  function openModal(title, bodyHtml, onSave) {
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = bodyHtml;
    const m = document.getElementById('modalBackdrop');
    m.classList.add('open');
    document.getElementById('modalSaveBtn').onclick = () => {
      if (onSave() !== false) m.classList.remove('open');
    };
  }
  function closeModal() { document.getElementById('modalBackdrop').classList.remove('open'); }

  function openLogHazardModal() {
    const defLat = state.lastGps ? state.lastGps.lat : (map ? map.getCenter().lat : 52.53);
    const defLon = state.lastGps ? state.lastGps.lon : (map ? map.getCenter().lng : -1.93);
    const defRoute = state.selectedRoute === 'ALL' ? '51' : state.selectedRoute;
    openModal(
      'Log Hazard / Exact Stop Cue',
      `<label class="field-label">Route</label>
       <select id="hzRoute" class="field-select">
         <option value="ALL">All Routes</option>
         ${window.ROUTE_ORDER.map(r => `<option value="${r}" ${r === defRoute ? 'selected' : ''}>${r}</option>`).join('')}
       </select>
       <label class="field-label">Short Title (e.g. Tight left turn / Low bridge / Bus gate)</label>
       <input id="hzTitle" class="field-input" placeholder="Pin name" />
       <label class="field-label">Cue / Hazard Note</label>
       <textarea id="hzNote" class="note-ta" placeholder="What to watch for here…"></textarea>
       <div style="font-size:11px;color:var(--muted);">Pinned at: ${defLat.toFixed(5)}, ${defLon.toFixed(5)} (${state.lastGps ? 'Your live GPS' : 'Current map centre'})</div>`,
      () => {
        const title = (document.getElementById('hzTitle').value || '').trim();
        if (!title) { toast('Enter a short title first.'); return false; }
        state.hazards.push({
          id: 'h_' + Date.now(), route: document.getElementById('hzRoute').value,
          title, note: (document.getElementById('hzNote').value || '').trim(),
          lat: defLat, lon: defLon, ts: Date.now()
        });
        saveJSON(LS_HAZARDS, state.hazards);
        renderMapRoutesAndStops(false);
        renderNotes();
        toast('Pinned hazard/cue saved.');
      }
    );
  }

  function switchTab(tabId) {
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabId}`));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
    if (tabId === 'map' && map) setTimeout(() => map.invalidateSize(), 60);
    if (tabId === 'stops') renderStopsList();
    if (tabId === 'cards') renderFlashcard();
    if (tabId === 'quiz') renderQuiz();
    if (tabId === 'notes') renderNotes();
    if (tabId === 'install') renderCacheStatus();
  }

  function syncDirectionButtons() {
    document.querySelectorAll('[data-dir]').forEach(b => b.classList.toggle('active', b.dataset.dir === state.dir));
    document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === state.stopFilter));
    document.querySelectorAll('[data-num]').forEach(b => b.classList.toggle('active', b.dataset.num === state.showNumbers));
  }

  function renderAll(shouldFitMap = false) {
    renderRoutePills();
    syncDirectionButtons();
    renderMapRoutesAndStops(shouldFitMap);
    renderStopsList();
    renderCacheStatus();
  }

  function exportBackup() {
    const payload = {
      app: 'walsall-city-route-trainer-v5',
      exportedAt: new Date().toISOString(),
      learned: state.learned, stopNotes: state.stopNotes,
      journal: state.journal, hazards: state.hazards, osmCache: state.osmCache
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `walsall-routes-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast('Backup JSON exported!');
  }

  function importBackup(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const d = JSON.parse(reader.result);
        if (d.learned) { state.learned = d.learned; saveJSON(LS_LEARNED, state.learned); }
        if (d.stopNotes) { state.stopNotes = d.stopNotes; saveJSON(LS_STOP_NOTES, state.stopNotes); }
        if (d.journal) { state.journal = d.journal; saveJSON(LS_JOURNAL, state.journal); }
        if (d.hazards) { state.hazards = d.hazards; saveJSON(LS_HAZARDS, state.hazards); }
        if (d.osmCache) { state.osmCache = d.osmCache; await window.OsmSync.saveCache(d.osmCache); }
        ensureVisibleSelection();
        renderAll(true); renderNotes();
        toast('Backup imported cleanly!');
      } catch { toast('Invalid backup JSON file.'); }
    };
    reader.readAsText(file);
  }

  async function boot() {
    applyTheme(localStorage.getItem(LS_THEME) || 'dark');
    document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    document.getElementById('themeBtn').addEventListener('click', () => {
      applyTheme(document.documentElement.classList.contains('light') ? 'dark' : 'light');
    });
    document.querySelectorAll('[data-dir]').forEach(b => b.addEventListener('click', () => { state.dir = b.dataset.dir; renderAll(true); }));
    document.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => {
      state.stopFilter = b.dataset.filter; syncDirectionButtons(); renderStopMarkersOnly(); renderStopsList();
    }));
    document.querySelectorAll('[data-num]').forEach(b => b.addEventListener('click', () => {
      state.showNumbers = b.dataset.num; syncDirectionButtons(); renderStopMarkersOnly();
    }));
    document.querySelectorAll('.bm-btn').forEach(b => b.addEventListener('click', () => setBasemap(b.dataset.bm)));

    document.getElementById('fitBtn').addEventListener('click', () => renderMapRoutesAndStops(true));
    document.getElementById('gpsBtn').addEventListener('click', toggleGPS);
    document.getElementById('logBtn').addEventListener('click', openLogHazardModal);
    document.getElementById('syncPill').addEventListener('click', () => runSync(true));
    document.getElementById('syncCacheBtn').addEventListener('click', () => runSync(true));
    document.getElementById('clearCacheBtn').addEventListener('click', async () => {
      await window.OsmSync.clearCache();
      state.osmCache = null; state.syncStatus = 'idle'; renderAll(false);
      toast('OSM cache cleared.');
    });
    document.getElementById('exportBtn').addEventListener('click', exportBackup);
    document.getElementById('importFile').addEventListener('change', e => { if (e.target.files && e.target.files[0]) importBackup(e.target.files[0]); });
    document.getElementById('modalCancelBtn').addEventListener('click', closeModal);
    document.getElementById('stopSearch').addEventListener('input', renderStopsList);

    document.getElementById('fcCard').addEventListener('click', () => { state.fcFlipped = !state.fcFlipped; renderFlashcard(); });
    document.getElementById('fcPrev').addEventListener('click', () => { state.fcIdx--; state.fcFlipped = false; renderFlashcard(); });
    document.getElementById('fcNext').addEventListener('click', () => { state.fcIdx++; state.fcFlipped = false; renderFlashcard(); });
    document.getElementById('fcFilter').addEventListener('change', e => { state.fcFilter = e.target.value; state.fcIdx = 0; state.fcFlipped = false; renderFlashcard(); });

    document.getElementById('quizNext').addEventListener('click', () => { state.quizIdx = (state.quizIdx + 1) % window.QUIZ_QUESTIONS.length; renderQuiz(); });
    document.getElementById('quizReset').addEventListener('click', () => { state.quizIdx = 0; state.quizScore = 0; renderQuiz(); });

    document.getElementById('addNoteBtn').addEventListener('click', () => {
      const txt = (document.getElementById('newNoteText').value || '').trim();
      if (!txt) return toast('Write a quick note first.');
      state.journal.push({ id: 'n_' + Date.now(), route: document.getElementById('newNoteRoute').value, text: txt, ts: Date.now() });
      saveJSON(LS_JOURNAL, state.journal);
      document.getElementById('newNoteText').value = '';
      renderNotes(); toast('Note saved!');
    });

    initMap();
    state.osmCache = await window.OsmSync.loadCache();
    ensureVisibleSelection();
    renderAll(Boolean(state.osmCache));
    renderFlashcard(); renderQuiz(); renderNotes();

    const staleMs = 14 * 24 * 60 * 60 * 1000;
    const cs = cacheStats(state.osmCache);
    const outOfDateSchema = !state.osmCache || state.osmCache.cacheVersion !== window.OsmSync.CACHE_VERSION;
    const isIncomplete = outOfDateSchema || cs.dirsWithSegs < 12 || cs.gpsStops === 0;
    const isStale = isIncomplete || (Date.now() - new Date(state.osmCache.syncedAt).getTime() > staleMs);
    if (isStale && navigator.onLine) runSync(false);

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('./sw.js').catch(e => console.warn('SW reg skipped:', e));
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
