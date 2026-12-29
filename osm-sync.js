(function () {
  const DB_NAME = 'WalsallRoutesV5DB';
  const DB_STORE = 'cache';
  const CACHE_KEY = 'osm_routes_v5';
  const BHAM = { lat: 52.4823, lon: -1.8926 };
  const WALSALL = { lat: 52.5854, lon: -1.9826 };

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter'
  ];

  const BBOX = '52.46,-2.08,52.72,-1.78';

  function buildCombinedQuery() {
    return `[out:json][timeout:45];
rel["type"="route"]["route"="bus"]["ref"~"^ *(51|[Xx]51|936|937|997|998) *$"](${BBOX})->.r;
.r out geom;
node(r.r)->.n;
.n out body;
way(r.r:"platform")->.wp;
.wp out center tags;`;
  }

  function buildSingleRouteQuery(ref) {
    const refPat = ref === 'X51' ? '[Xx]51' : ref;
    return `[out:json][timeout:30];
rel["type"="route"]["route"="bus"]["ref"~"^ *${refPat} *$"](${BBOX})->.r;
.r out geom;
node(r.r);
out body;
way(r.r:"platform");
out center tags;`;
  }

  function haversineM(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function normName(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/\(.*?\)/g, '')
      .replace(/\b(stop|stand|adj|opp|adjacent|opposite|near|after|before)\b/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      try {
        const raw = localStorage.getItem(DB_STORE + ':' + key);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    }
  }

  async function idbSet(key, val) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch {
      try {
        localStorage.setItem(DB_STORE + ':' + key, JSON.stringify(val));
        return true;
      } catch { return false; }
    }
  }

  async function idbClear() {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
    try { localStorage.removeItem(DB_STORE + ':' + CACHE_KEY); } catch {}
  }

  async function postOverpass(url, query, timeoutMs) {
    const host = new URL(url).hostname;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: 'data=' + encodeURIComponent(query),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${host}`);
      const json = await resp.json();
      if (json.remark && /runtime error|timeout|memory|busy|too many|aborted|exceeded/i.test(json.remark)) {
        throw new Error(`Overpass remark (${host}): ${json.remark}`);
      }
      if (!Array.isArray(json.elements)) throw new Error(`Unexpected JSON from ${host}`);
      return { json, host };
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  function geomCenter(geometry) {
    if (!Array.isArray(geometry) || !geometry.length) return null;
    let sumLat = 0, sumLon = 0, n = 0;
    for (const g of geometry) {
      if (g && typeof g.lat === 'number' && typeof g.lon === 'number') {
        sumLat += g.lat; sumLon += g.lon; n++;
      }
    }
    return n ? { lat: sumLat / n, lon: sumLon / n } : null;
  }

  function extractRoadSegments(members) {
    const wayGeoms = [];
    for (const m of (members || [])) {
      if (m.type !== 'way') continue;
      const role = String(m.role || '').toLowerCase();
      if (role.includes('platform') || role.includes('stop')) continue;
      if (!Array.isArray(m.geometry) || m.geometry.length < 2) continue;
      const pts = [];
      for (const g of m.geometry) {
        if (g && typeof g.lat === 'number' && typeof g.lon === 'number') {
          pts.push([g.lat, g.lon]);
        }
      }
      if (pts.length >= 2) wayGeoms.push(pts);
    }
    if (!wayGeoms.length) return [];

    const segments = [];
    let current = wayGeoms[0].slice();
    for (let i = 1; i < wayGeoms.length; i++) {
      const w = wayGeoms[i];
      const curEnd = current[current.length - 1];
      const dStart = haversineM(curEnd[0], curEnd[1], w[0][0], w[0][1]);
      const dEnd = haversineM(curEnd[0], curEnd[1], w[w.length - 1][0], w[w.length - 1][1]);

      if (i === 1 && Math.min(dStart, dEnd) > 45) {
        const curStart = current[0];
        const ds2 = haversineM(curStart[0], curStart[1], w[0][0], w[0][1]);
        const de2 = haversineM(curStart[0], curStart[1], w[w.length - 1][0], w[w.length - 1][1]);
        if (Math.min(ds2, de2) <= 45) {
          current.reverse();
          const chosen = de2 < ds2 ? w.slice().reverse() : w.slice();
          current.push(...chosen.slice(1));
          continue;
        }
      }

      if (Math.min(dStart, dEnd) <= 45) {
        const nextPts = dEnd < dStart ? w.slice().reverse() : w.slice();
        if (Math.min(dStart, dEnd) < 3) current.push(...nextPts.slice(1));
        else current.push(...nextPts);
      } else {
        segments.push(current);
        current = w.slice();
      }
    }
    if (current.length >= 2) segments.push(current);
    return segments;
  }

  function extractOrderedStops(members, nodeMap, wayPlatMap) {
    const platforms = [];
    const stopPositions = [];
    const otherNodes = [];
    let rawNodeMembers = 0;
    let rawWayPlatMembers = 0;
    const rolesSeen = new Set();

    for (const m of (members || [])) {
      const role = String(m.role || '').toLowerCase();
      rolesSeen.add(role || '(empty)');
      if (m.type === 'node') {
        rawNodeMembers++;
        const refId = Number(m.ref);
        const full = nodeMap.get(refId) || nodeMap.get(m.ref);
        const lat = typeof m.lat === 'number' ? m.lat : (full && full.lat);
        const lon = typeof m.lon === 'number' ? m.lon : (full && full.lon);
        const tags = (full && full.tags) || {};
        if (typeof lat !== 'number' || typeof lon !== 'number') continue;

        const item = {
          osmId: 'n' + m.ref, lat, lon, role,
          name: tags.name || tags['naptan:CommonName'] || tags.description || '',
          stand: tags.local_ref || tags.ref || tags['naptan:Indicator'] || '',
          atco: tags['naptan:AtcoCode'] || '',
          street: tags['naptan:Street'] || tags['addr:street'] || '',
          highway: tags.highway || '',
          pt: tags.public_transport || ''
        };
        if (role.includes('platform')) platforms.push(item);
        else if (role.includes('stop')) stopPositions.push(item);
        else if (item.highway === 'bus_stop' || item.pt === 'platform' || item.pt === 'stop_position') otherNodes.push(item);
      } else if (m.type === 'way' && role.includes('platform')) {
        rawWayPlatMembers++;
        const refId = Number(m.ref);
        const wp = wayPlatMap.get(refId) || wayPlatMap.get(m.ref);
        const center = (wp && wp.center) || geomCenter(m.geometry);
        if (center) {
          const tags = (wp && wp.tags) || {};
          platforms.push({
            osmId: 'w' + m.ref, lat: center.lat, lon: center.lon, role,
            name: tags.name || tags['naptan:CommonName'] || '',
            stand: tags.local_ref || tags.ref || tags['naptan:Indicator'] || '',
            atco: tags['naptan:AtcoCode'] || '',
            street: tags['naptan:Street'] || '',
            highway: '', pt: 'platform'
          });
        }
      }
    }

    let raw = platforms.length >= Math.max(stopPositions.length * 0.6, 4)
      ? platforms
      : (stopPositions.length >= 4 ? stopPositions : (platforms.length ? platforms : otherNodes));

    const helpers = [...stopPositions, ...platforms, ...otherNodes];
    raw = raw.map(st => {
      if (!st.name || !st.atco || !st.stand) {
        let best = null, bestD = 55;
        for (const h of helpers) {
          if (h.osmId === st.osmId) continue;
          const d = haversineM(st.lat, st.lon, h.lat, h.lon);
          if (d < bestD && (h.name || h.atco || h.stand)) {
            bestD = d; best = h;
          }
        }
        if (best) {
          if (!st.name && best.name) st.name = best.name;
          if (!st.atco && best.atco) st.atco = best.atco;
          if (!st.stand && best.stand) st.stand = best.stand;
          if (!st.street && best.street) st.street = best.street;
        }
      }
      return st;
    });

    const clean = [];
    for (const st of raw) {
      const prev = clean[clean.length - 1];
      if (prev) {
        const sameAtco = st.atco && prev.atco && st.atco === prev.atco;
        const d = haversineM(prev.lat, prev.lon, st.lat, st.lon);
        const sameNm = st.name && prev.name && normName(st.name) === normName(prev.name) && d < 90;
        if (sameAtco || sameNm) {
          if (!prev.stand && st.stand) prev.stand = st.stand;
          if (!prev.atco && st.atco) prev.atco = st.atco;
          continue;
        }
      }
      clean.push({
        name: st.name || (st.street ? st.street : 'Bus Stop'),
        stand: st.stand || '',
        atco: st.atco || '',
        street: st.street || '',
        lat: Number(st.lat.toFixed(6)),
        lon: Number(st.lon.toFixed(6)),
        timing: false,
        osmId: st.osmId
      });
    }

    const timingKeys = [
      'old square', 'dale end', 'walsall bus station', 'perry barr rail', 'wellhead lane',
      'scott arms', 'tower hill', 'kingstanding library', 'pheasey church', 'aldridge shopping',
      'rising sun', 'hardwick road', 'six ways', 'walsall town hall', 'foley arms',
      'drakes drum', 'the queslett', 'barr beacon', 'sutton oak', 'shire oak',
      'cannock bus station', 'bloxwich'
    ];
    clean.forEach((s, i) => {
      const ln = s.name.toLowerCase();
      s.timing = (i === 0 || i === clean.length - 1 || timingKeys.some(k => ln.includes(k)));
    });
    return {
      stops: clean,
      rawNodeMembers,
      rawWayPlatMembers,
      platCount: platforms.length,
      stopPosCount: stopPositions.length,
      otherNodeCount: otherNodes.length,
      roles: Array.from(rolesSeen).slice(0, 6)
    };
  }

  function classifyDirection(rel, stops, segments, refRaw) {
    const tags = rel.tags || {};
    const fromTxt = String(tags.from || '').toLowerCase();
    const toTxt = String(tags.to || '').toLowerCase();
    if (fromTxt.includes('birmingham') && !toTxt.includes('birmingham')) return 'outbound';
    if (toTxt.includes('birmingham') && !fromTxt.includes('birmingham')) return 'inbound';

    const fb = window.ROUTES_FALLBACK[refRaw] || {};
    const kws = fb.destKeywords || [];
    if (kws.some(k => toTxt.includes(k)) && !kws.some(k => fromTxt.includes(k))) return 'outbound';
    if (kws.some(k => fromTxt.includes(k)) && !kws.some(k => toTxt.includes(k))) return 'inbound';

    let pStart = null, pEnd = null;
    if (stops.length >= 2) { pStart = stops[0]; pEnd = stops[stops.length - 1]; }
    else if (segments.length >= 1) {
      const s0 = segments[0], sN = segments[segments.length - 1];
      pStart = { lat: s0[0][0], lon: s0[0][1] };
      pEnd = { lat: sN[sN.length - 1][0], lon: sN[sN.length - 1][1] };
    }
    if (!pStart || !pEnd) return null;
    const dStart = haversineM(pStart.lat, pStart.lon, BHAM.lat, BHAM.lon);
    const dEnd = haversineM(pEnd.lat, pEnd.lon, BHAM.lat, BHAM.lon);
    return dStart <= dEnd ? 'outbound' : 'inbound';
  }

  function nearCorridor(stops, segments) {
    let minBham = Infinity, minWalsall = Infinity;
    const check = (lat, lon) => {
      const db = haversineM(lat, lon, BHAM.lat, BHAM.lon);
      const dw = haversineM(lat, lon, WALSALL.lat, WALSALL.lon);
      if (db < minBham) minBham = db;
      if (dw < minWalsall) minWalsall = dw;
    };
    for (const s of stops) check(s.lat, s.lon);
    if (minBham === Infinity) {
      for (const seg of segments) {
        for (let i = 0; i < seg.length; i += Math.max(1, Math.floor(seg.length / 25))) {
          check(seg[i][0], seg[i][1]);
        }
      }
    }
    return (minBham < 4500 || minWalsall < 4500);
  }

  function countSegPts(segments) {
    return (segments || []).reduce((acc, s) => acc + s.length, 0);
  }

  function routeQuality(r) {
    if (!r) return -1;
    const stopLen = (r.stops || []).length;
    const pts = countSegPts(r.segments);
    return (stopLen >= 2 ? 100000 : 0) + stopLen * 100 + (pts >= 20 ? 5000 : 0) + Math.min(pts, 4000);
  }

  function summarizeRoutes(routesObj) {
    let dirs = 0, dirsWithSegs = 0, dirsWithStops = 0, totalStops = 0;
    for (const ref of window.ROUTE_ORDER) {
      for (const dir of ['outbound', 'inbound']) {
        const r = routesObj && routesObj[ref] && routesObj[ref][dir];
        if (!r) continue;
        dirs++;
        if (r.segments && r.segments.length) dirsWithSegs++;
        if (r.stops && r.stops.length) { dirsWithStops++; totalStops += r.stops.length; }
      }
    }
    return { dirs, dirsWithSegs, dirsWithStops, totalStops };
  }

  function parseOverpassResponse(json, sourceHost) {
    const nodeMap = new Map();
    const wayPlatMap = new Map();
    const rels = [];
    for (const el of (json.elements || [])) {
      if (el.type === 'node') nodeMap.set(Number(el.id), el);
      else if (el.type === 'way') wayPlatMap.set(Number(el.id), el);
      else if (el.type === 'relation') rels.push(el);
    }

    const candidates = {};
    for (const ref of window.ROUTE_ORDER) candidates[ref] = { outbound: [], inbound: [] };

    const skipped = { refMismatch: 0, outsideCorridor: 0, noDir: 0 };
    const perRelSample = [];

    for (const rel of rels) {
      const tags = rel.tags || {};
      const refRaw = String(tags.ref || '').trim().toUpperCase();
      if (!candidates[refRaw]) { skipped.refMismatch++; continue; }

      const stopInfo = extractOrderedStops(rel.members, nodeMap, wayPlatMap);
      const stops = stopInfo.stops;
      const segments = extractRoadSegments(rel.members);
      if (!nearCorridor(stops, segments)) { skipped.outsideCorridor++; continue; }

      const dir = classifyDirection(rel, stops, segments, refRaw);
      if (!dir) { skipped.noDir++; continue; }

      const fb = window.ROUTES_FALLBACK[refRaw] || {};
      const metaText = `${tags.name || ''} ${tags.from || ''} ${tags.to || ''} ${tags.via || ''}`.toLowerCase();
      const opText = `${tags.operator || ''} ${tags.network || ''}`.toLowerCase();
      const totalPts = countSegPts(segments);

      let score = stops.length * 4 + Math.min(totalPts, 1500) * 0.25;
      if (/west midlands|national express|nxwm|tfwm|wm bus/.test(opText)) score += 600;
      if (metaText.includes('birmingham')) score += 300;
      if ((fb.destKeywords || []).some(k => metaText.includes(k))) score += 450;
      if (/school|short|depot/.test(metaText)) score -= 500;
      if (stops.length < 8 && refRaw !== 'X51') score -= 400;

      perRelSample.push(
        `${refRaw}/${dir[0]} rel:${rel.id} stops:${stops.length} (nMem:${stopInfo.rawNodeMembers},wPlat:${stopInfo.rawWayPlatMembers},p:${stopInfo.platCount},s:${stopInfo.stopPosCount}) segs:${segments.length}`
      );

      candidates[refRaw][dir].push({
        relId: rel.id, from: tags.from || '', to: tags.to || '',
        operator: tags.operator || 'West Midlands Bus',
        stops, segments, totalPts, score
      });
    }

    const routes = {};
    for (const ref of window.ROUTE_ORDER) {
      routes[ref] = {};
      for (const dir of ['outbound', 'inbound']) {
        const list = candidates[ref][dir].sort((a, b) => b.score - a.score);
        if (list.length > 0) {
          const best = list[0];
          routes[ref][dir] = {
            relId: best.relId, from: best.from, to: best.to, operator: best.operator,
            stops: best.stops, segments: best.segments,
            geometrySource: best.totalPts >= 20 ? 'osm' : 'none'
          };
        }
      }
    }

    return {
      routes,
      osmBase: (json.osm3s && json.osm3s.timestamp_osm_base) || '',
      sourceHost,
      stats: {
        host: sourceHost,
        elements: (json.elements || []).length,
        nodes: nodeMap.size,
        ways: wayPlatMap.size,
        rels: rels.length,
        skipped,
        remark: json.remark || '',
        sample: perRelSample.slice(0, 16)
      }
    };
  }

  function mergeInto(targetRoutes, incomingRoutes) {
    let improved = 0;
    for (const ref of window.ROUTE_ORDER) {
      if (!targetRoutes[ref]) targetRoutes[ref] = {};
      for (const dir of ['outbound', 'inbound']) {
        const cur = targetRoutes[ref][dir];
        const inc = incomingRoutes && incomingRoutes[ref] && incomingRoutes[ref][dir];
        if (inc && routeQuality(inc) > routeQuality(cur)) {
          targetRoutes[ref][dir] = inc;
          improved++;
        }
      }
    }
    return improved;
  }

  async function snapWithOSRM(stops) {
    if (!stops || stops.length < 2) return [];
    const maxPts = 90;
    const sampled = [];
    if (stops.length <= maxPts) sampled.push(...stops);
    else {
      const step = (stops.length - 1) / (maxPts - 1);
      for (let i = 0; i < maxPts; i++) sampled.push(stops[Math.round(i * step)]);
    }
    const coordStr = sampled.map(s => `${s.lon.toFixed(6)},${s.lat.toFixed(6)}`).join(';');
    const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16000);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error('OSRM HTTP ' + resp.status);
      const data = await resp.json();
      if (data.code !== 'Ok' || !data.routes || !data.routes[0]) throw new Error('OSRM no route');
      const coords = data.routes[0].geometry.coordinates.map(([lon, lat]) => [lat, lon]);
      return coords.length >= 2 ? [coords] : [];
    } catch (e) {
      clearTimeout(timer);
      console.warn('OSRM snap failed:', e);
      return [];
    }
  }

  async function syncAll(onStatus) {
    const mergedRoutes = {};
    const attempts = [];
    const hostsUsed = new Set();
    let osmBase = '';
    let lastErr = null;
    let firstGoodStats = null;

    // 1. Try combined query across BOTH mirrors (don't stop early on a partial / 0-stop reply)
    for (let i = 0; i < OVERPASS_ENDPOINTS.length; i++) {
      const url = OVERPASS_ENDPOINTS[i];
      const host = new URL(url).hostname;
      if (onStatus) onStatus(`Querying ${host}…`);
      try {
        const { json } = await postOverpass(url, buildCombinedQuery(), i === 0 ? 40000 : 50000);
        const parsed = parseOverpassResponse(json, host);
        const s = summarizeRoutes(parsed.routes);
        attempts.push(
          `${host} combined: el=${parsed.stats.elements} (n=${parsed.stats.nodes},w=${parsed.stats.ways},r=${parsed.stats.rels}) -> ${s.dirsWithSegs}/12 lines, ${s.totalStops} stops`
        );
        if (parsed.osmBase && !osmBase) osmBase = parsed.osmBase;
        if (!firstGoodStats || parsed.stats.nodes > firstGoodStats.nodes) firstGoodStats = parsed.stats;
        if (mergeInto(mergedRoutes, parsed.routes) > 0) hostsUsed.add(host);

        const total = summarizeRoutes(mergedRoutes);
        if (total.dirsWithSegs === 12 && total.dirsWithStops === 12) break;
      } catch (err) {
        lastErr = err;
        attempts.push(`${host} combined ERR: ${err.message}`);
        console.warn('Overpass mirror failed:', url, err);
      }
    }

    // 2. Per-route fallback for any route missing a direction or missing stops
    const missingRefs = window.ROUTE_ORDER.filter(ref => {
      const rOut = mergedRoutes[ref] && mergedRoutes[ref].outbound;
      const rIn = mergedRoutes[ref] && mergedRoutes[ref].inbound;
      const okOut = rOut && rOut.segments && rOut.segments.length && rOut.stops && rOut.stops.length >= 2;
      const okIn = rIn && rIn.segments && rIn.segments.length && rIn.stops && rIn.stops.length >= 2;
      return !(okOut && okIn);
    });

    if (missingRefs.length > 0 && missingRefs.length <= 6) {
      for (const ref of missingRefs) {
        if (onStatus) onStatus(`Retrying route ${ref} individually…`);
        let gotBetter = false;
        for (const url of OVERPASS_ENDPOINTS) {
          const host = new URL(url).hostname;
          try {
            const { json } = await postOverpass(url, buildSingleRouteQuery(ref), 30000);
            const parsed = parseOverpassResponse(json, host);
            const s = summarizeRoutes(parsed.routes);
            if (parsed.osmBase && !osmBase) osmBase = parsed.osmBase;
            if (parsed.stats.sample.length) {
              firstGoodStats = firstGoodStats || parsed.stats;
            }
            const inc = mergeInto(mergedRoutes, parsed.routes);
            attempts.push(`${host} ref=${ref}: el=${parsed.stats.elements} (n=${parsed.stats.nodes},r=${parsed.stats.rels}) -> ${s.dirsWithSegs} lines, ${s.totalStops} stops`);
            if (inc > 0) { hostsUsed.add(host); gotBetter = true; }
            const rOut = mergedRoutes[ref] && mergedRoutes[ref].outbound;
            const rIn = mergedRoutes[ref] && mergedRoutes[ref].inbound;
            if (rOut && rIn && rOut.stops.length >= 2 && rIn.stops.length >= 2 && rOut.segments.length && rIn.segments.length) {
              break;
            }
          } catch (err) {
            lastErr = err;
            attempts.push(`${host} ref=${ref} ERR: ${err.message}`);
          }
        }
        if (!gotBetter) continue;
      }
    }

    // 3. Road-snap with OSRM for any direction that has stops but no OSM line geometry
    for (const ref of window.ROUTE_ORDER) {
      for (const dir of ['outbound', 'inbound']) {
        const r = mergedRoutes[ref] && mergedRoutes[ref][dir];
        if (r && r.stops && r.stops.length >= 2 && r.geometrySource !== 'osm') {
          if (onStatus) onStatus(`Snapping ${ref} (${dir}) to roads via OSRM…`);
          const snapped = await snapWithOSRM(r.stops);
          if (snapped.length) { r.segments = snapped; r.geometrySource = 'osrm'; }
        }
      }
    }

    const finalSum = summarizeRoutes(mergedRoutes);
    if (finalSum.dirsWithSegs === 0 && finalSum.dirsWithStops === 0) {
      throw new Error(
        `No OSM routes parsed. ${attempts.slice(0, 3).join(' | ') || (lastErr && lastErr.message) || ''}`
      );
    }

    const result = {
      syncedAt: new Date().toISOString(),
      osmBase,
      sourceHost: Array.from(hostsUsed).join(', ') || 'overpass',
      routes: mergedRoutes,
      debug: {
        attempts,
        skipped: firstGoodStats ? firstGoodStats.skipped : {},
        sample: firstGoodStats ? firstGoodStats.sample : [],
        remark: firstGoodStats ? firstGoodStats.remark : ''
      }
    };

    const saved = await idbSet(CACHE_KEY, result);
    if (!saved) console.warn('Could not persist OSM cache to IndexedDB or localStorage');
    return result;
  }

  function sliceX51AtWalsall(stops, segments, dir) {
    if (!stops || !stops.length) {
      const maxLat = WALSALL.lat + 0.004;
      const subSegs = [];
      for (const seg of (segments || [])) {
        const kept = [];
        for (const pt of seg) {
          if (pt[0] <= maxLat) kept.push(pt);
          else if (kept.length >= 2) { subSegs.push(kept.slice()); kept.length = 0; }
        }
        if (kept.length >= 2) subSegs.push(kept);
      }
      return { stops: [], segments: subSegs.length ? subSegs : (segments || []) };
    }
    let wIdx = -1, bestD = Infinity;
    stops.forEach((s, i) => {
      const d = haversineM(s.lat, s.lon, WALSALL.lat, WALSALL.lon);
      if (d < bestD && (d < 450 || /walsall bus station/i.test(s.name))) { bestD = d; wIdx = i; }
    });
    if (wIdx === -1) return { stops, segments };
    const subStops = dir === 'outbound' ? stops.slice(0, wIdx + 1) : stops.slice(wIdx);
    const maxLat = stops[wIdx].lat + 0.004;
    const subSegs = [];
    for (const seg of (segments || [])) {
      const kept = [];
      for (const pt of seg) {
        if (pt[0] <= maxLat) kept.push(pt);
        else if (kept.length >= 2) { subSegs.push(kept.slice()); kept.length = 0; }
      }
      if (kept.length >= 2) subSegs.push(kept);
    }
    return { stops: subStops, segments: subSegs.length ? subSegs : segments };
  }

  window.OsmSync = {
    BHAM, WALSALL, haversineM, normName,
    loadCache: () => idbGet(CACHE_KEY),
    saveCache: (data) => idbSet(CACHE_KEY, data),
    clearCache: idbClear,
    syncAll, sliceX51AtWalsall
  };
})();
