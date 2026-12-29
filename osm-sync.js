(function () {
  const DB_NAME = 'WalsallRoutesV5DB';
  const DB_STORE = 'cache';
  const CACHE_KEY = 'osm_routes_v5';
  const CACHE_VERSION = 3;

  const BHAM = { lat: 52.4823, lon: -1.8926 };
  const WALSALL = { lat: 52.5854, lon: -1.9826 };
  const CANNOCK = { lat: 52.6907, lon: -2.0311 };
  const BROWNHILLS = { lat: 52.6333, lon: -1.9333 };
  const STREETLY = { lat: 52.5850, lon: -1.8900 };

  const OUTER_HUBS = {
    '51': WALSALL,
    'X51': CANNOCK,
    '936': WALSALL,
    '937': BROWNHILLS,
    '997': WALSALL,
    '998': STREETLY
  };

  const BEARING_VEC = {
    N: [0, 1], NE: [0.7071, 0.7071], E: [1, 0], SE: [0.7071, -0.7071],
    S: [0, -1], SW: [-0.7071, -0.7071], W: [-1, 0], NW: [-0.7071, 0.7071]
  };

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter'
  ];

  const REL_BBOX = '52.46,-2.08,52.72,-1.78';
  const STOP_BBOX = '52.47,-2.06,52.71,-1.80';

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function buildCombinedQuery() {
    return `[out:json][timeout:35];
rel["route"="bus"]["ref"~"(^|;) *(51|[Xx]51|936|937|997|998) *(;|$)"](${REL_BBOX})->.r;
.r out geom;
node(r.r)->.n;
.n out body;
way(r.r:"platform")->.wp;
.wp out center tags;`;
  }

  function buildBusStopsQuery() {
    return `[out:json][timeout:45];
(
  node["highway"="bus_stop"](${STOP_BBOX});
  node["public_transport"="platform"]["bus"!="no"]["tram"!="yes"]["rail"!="yes"](${STOP_BBOX});
  way["public_transport"="platform"]["bus"!="no"]["tram"!="yes"]["rail"!="yes"](${STOP_BBOX});
);
out center body;`;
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
      .replace(/['’`´]/g, '')
      .replace(/\(.*?\)/g, ' ')
      .replace(/\bo\/s\b/g, ' ')
      .replace(/\b(stop|stand|bay|platform|adj|opp|outside|adjacent|opposite|near|after|before|beyond|nr|the|bus|station|ph|pub|inn|hotel|playing)\b/g, ' ')
      .replace(/\bsaint\b/g, 'st')
      .replace(/\broad\b/g, 'rd')
      .replace(/\bstreet\b/g, 'st')
      .replace(/\bavenue\b/g, 'ave')
      .replace(/\bdrive\b/g, 'dr')
      .replace(/\bsquare\b/g, 'sq')
      .replace(/\blane\b/g, 'ln')
      .replace(/\bclose\b/g, 'cl')
      .replace(/\bcrescent\b/g, 'cres')
      .replace(/\bcourt\b/g, 'ct')
      .replace(/\bgardens\b/g, 'gdns')
      .replace(/\bterrace\b/g, 'ter')
      .replace(/\bcentre\b/g, 'ctr')
      .replace(/\bcenter\b/g, 'ctr')
      .replace(/\bhospital\b/g, 'hosp')
      .replace(/\bpark\b/g, 'pk')
      .replace(/\brailway\b/g, 'rail')
      .replace(/\bschool\b/g, 'sch')
      .replace(/\bcollege\b/g, 'coll')
      .replace(/\bchurch\b/g, 'ch')
      .replace(/\blibrary\b/g, 'lib')
      .replace(/\bfields\b/g, 'field')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function compactName(s) {
    return String(s || '').replace(/\s+/g, '');
  }

  function normStand(s) {
    return String(s || '')
      .toUpperCase()
      .replace(/\b(STOP|STAND|BAY|PLATFORM|ADJ|OPP|NEAR|AFTER|BEFORE|OUTSIDE)\b/g, ' ')
      .replace(/[^A-Z0-9]+/g, '')
      .trim();
  }

  function extractParenStand(s) {
    const m = String(s || '').match(/\((?:stop|stand|bay)?\s*([A-Za-z0-9]{1,4})\)/i);
    return m ? m[1].toUpperCase() : '';
  }

  function extractHint(s) {
    const ls = String(s || '').toLowerCase();
    if (/\b(opp|opposite)\b/.test(ls)) return 'opp';
    if (/\b(adj|adjacent|o\/s|outside)\b/.test(ls)) return 'adj';
    if (/\bbefore\b/.test(ls)) return 'before';
    if (/\bafter\b/.test(ls)) return 'after';
    return '';
  }

  function tokenize(s) {
    const STOPWORDS = new Set(['rd', 'st', 'ln', 'dr', 'ave', 'cl', 'way', 'cres', 'pl', 'place', 'ct', 'row', 'and', 'at', 'of', 'on', 'by', 'to', 'in']);
    const raw = normName(s).split(/\s+/).filter(Boolean);
    const sig = raw.filter(t => t.length >= 2 && !STOPWORDS.has(t));
    return sig.length ? sig : raw.filter(t => t.length >= 2);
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

  async function fetchFirstGoodMirror(query, label, timeoutMs, attempts) {
    let lastErr = null;
    for (let i = 0; i < OVERPASS_ENDPOINTS.length; i++) {
      const url = OVERPASS_ENDPOINTS[i];
      const host = new URL(url).hostname;
      try {
        const { json } = await postOverpass(url, query, timeoutMs);
        attempts.push(`${host} ${label}: el=${json.elements.length}`);
        return { json, host };
      } catch (err) {
        lastErr = err;
        attempts.push(`${host} ${label} ERR: ${err.message}`);
        console.warn('Overpass failed:', label, host, err);
      }
    }
    throw lastErr || new Error(`All Overpass mirrors failed for ${label}`);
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
    for (const m of (members || [])) {
      const role = String(m.role || '').toLowerCase();
      if (m.type === 'node') {
        const full = nodeMap.get(Number(m.ref)) || nodeMap.get(m.ref);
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
        const wp = wayPlatMap.get(Number(m.ref)) || wayPlatMap.get(m.ref);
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
    const raw = platforms.length >= Math.max(stopPositions.length * 0.6, 4)
      ? platforms
      : (stopPositions.length >= 4 ? stopPositions : (platforms.length ? platforms : otherNodes));

    return raw.map(st => ({
      name: st.name || st.street || 'Bus Stop',
      stand: st.stand || '',
      atco: st.atco || '',
      street: st.street || '',
      lat: Number(st.lat.toFixed(6)),
      lon: Number(st.lon.toFixed(6)),
      timing: false,
      matched: true,
      osmId: st.osmId
    }));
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

  function minDistToPoint(stops, segments, target) {
    let minD = Infinity;
    for (const s of (stops || [])) {
      const d = haversineM(s.lat, s.lon, target.lat, target.lon);
      if (d < minD) minD = d;
    }
    for (const seg of (segments || [])) {
      const step = Math.max(1, Math.floor(seg.length / 30));
      for (let i = 0; i < seg.length; i += step) {
        const d = haversineM(seg[i][0], seg[i][1], target.lat, target.lon);
        if (d < minD) minD = d;
      }
      const last = seg[seg.length - 1];
      if (last) {
        const d = haversineM(last[0], last[1], target.lat, target.lon);
        if (d < minD) minD = d;
      }
    }
    return minD;
  }

  function countSegPts(segments) {
    return (segments || []).reduce((acc, s) => acc + s.length, 0);
  }

  function parseOverpassRelations(json, sourceHost) {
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
    const rejectedRels = [];

    for (const rel of rels) {
      const tags = rel.tags || {};
      if (tags.type === 'route_master') continue;
      const refTokens = String(tags.ref || '').split(';').map(t => t.trim().toUpperCase()).filter(Boolean);
      const matchedRefs = refTokens.filter(t => Boolean(candidates[t]));
      if (!matchedRefs.length) continue;

      const stops = extractOrderedStops(rel.members, nodeMap, wayPlatMap);
      const segments = extractRoadSegments(rel.members);
      const dBham = minDistToPoint(stops, segments, BHAM);

      for (const refRaw of matchedRefs) {
        const hub = OUTER_HUBS[refRaw] || WALSALL;
        const dOuter = minDistToPoint(stops, segments, hub);
        // Reject stale or wrong-destination OSM relations (e.g. 936 ending in Brownhills instead of Walsall)
        if (dBham > 2800 || dOuter > 3500) {
          rejectedRels.push(`${refRaw} rel=${rel.id} REJECTED (dBham=${Math.round(dBham)}m, dHub=${Math.round(dOuter)}m)`);
          continue;
        }
        const dir = classifyDirection(rel, stops, segments, refRaw);
        if (!dir) continue;
        const fb = window.ROUTES_FALLBACK[refRaw] || {};
        const metaText = `${tags.name || ''} ${tags.from || ''} ${tags.to || ''} ${tags.via || ''}`.toLowerCase();
        const opText = `${tags.operator || ''} ${tags.network || ''}`.toLowerCase();
        const totalPts = countSegPts(segments);
        let score = stops.length * 4 + Math.min(totalPts, 1500) * 0.25;
        if (/west midlands|national express|nxwm|tfwm|wm bus/.test(opText)) score += 600;
        if (metaText.includes('birmingham')) score += 300;
        if ((fb.destKeywords || []).some(k => metaText.includes(k))) score += 450;
        if (/school|short|depot/.test(metaText)) score -= 500;
        candidates[refRaw][dir].push({
          relId: rel.id, from: tags.from || '', to: tags.to || '',
          operator: tags.operator || 'West Midlands Bus',
          stops, segments, totalPts, score
        });
      }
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
            geometrySource: best.totalPts >= 20 ? 'osm' : 'none',
            stopSource: best.stops.length >= 4 ? 'osm_rel' : 'none'
          };
        }
      }
    }
    return { routes, osmBase: (json.osm3s && json.osm3s.timestamp_osm_base) || '', sourceHost, relCount: rels.length, rejectedRels };
  }

  function buildDirectedSpine(segments, startAnchor, endAnchor) {
    if (!segments || !segments.length) return null;
    const pool = segments.filter(s => s && s.length >= 2);
    if (!pool.length) return null;

    const used = new Array(pool.length).fill(false);
    let bestI = 0, bestRev = false, bestD = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const s = pool[i];
      const d0 = haversineM(s[0][0], s[0][1], startAnchor.lat, startAnchor.lon);
      const d1 = haversineM(s[s.length - 1][0], s[s.length - 1][1], startAnchor.lat, startAnchor.lon);
      if (d0 < bestD) { bestD = d0; bestI = i; bestRev = false; }
      if (d1 < bestD) { bestD = d1; bestI = i; bestRev = true; }
    }

    used[bestI] = true;
    const spine = bestRev ? pool[bestI].slice().reverse() : pool[bestI].slice();
    let remaining = pool.length - 1;

    while (remaining > 0) {
      const head = spine[spine.length - 1];
      let nextI = -1, nextRev = false, nextD = Infinity;
      for (let i = 0; i < pool.length; i++) {
        if (used[i]) continue;
        const s = pool[i];
        const d0 = haversineM(head[0], head[1], s[0][0], s[0][1]);
        const d1 = haversineM(head[0], head[1], s[s.length - 1][0], s[s.length - 1][1]);
        if (d0 < nextD) { nextD = d0; nextI = i; nextRev = false; }
        if (d1 < nextD) { nextD = d1; nextI = i; nextRev = true; }
      }
      if (nextI === -1) break;
      used[nextI] = true;
      remaining--;
      const chosen = nextRev ? pool[nextI].slice().reverse() : pool[nextI].slice();
      if (nextD < 4) spine.push(...chosen.slice(1));
      else spine.push(...chosen);
    }

    const dStartToA = haversineM(spine[0][0], spine[0][1], startAnchor.lat, startAnchor.lon);
    const dEndToA = haversineM(spine[spine.length - 1][0], spine[spine.length - 1][1], startAnchor.lat, startAnchor.lon);
    const dEndToB = haversineM(spine[spine.length - 1][0], spine[spine.length - 1][1], endAnchor.lat, endAnchor.lon);
    const dStartToB = haversineM(spine[0][0], spine[0][1], endAnchor.lat, endAnchor.lon);
    if (dEndToA + dStartToB + 400 < dStartToA + dEndToB) spine.reverse();

    const edges = [];
    let totalLen = 0;
    for (let i = 0; i < spine.length - 1; i++) {
      const a = spine[i], b = spine[i + 1];
      const len = haversineM(a[0], a[1], b[0], b[1]);
      if (len < 0.2) continue;
      const mLat = 111320;
      const mLon = 111320 * Math.cos(((a[0] + b[0]) * 0.5) * Math.PI / 180);
      const dx = (b[1] - a[1]) * mLon;
      const dy = (b[0] - a[0]) * mLat;
      const mag = Math.hypot(dx, dy) || 1;
      edges.push({
        aLat: a[0], aLon: a[1], bLat: b[0], bLon: b[1],
        cumStart: totalLen, len,
        tx: dx / mag, ty: dy / mag
      });
      totalLen += len;
    }
    if (!edges.length) return null;

    const CELL = 0.0035;
    const grid = new Map();
    for (let ei = 0; ei < edges.length; ei++) {
      const e = edges[ei];
      const minR = Math.floor(Math.min(e.aLat, e.bLat) / CELL) - 1;
      const maxR = Math.floor(Math.max(e.aLat, e.bLat) / CELL) + 1;
      const minC = Math.floor(Math.min(e.aLon, e.bLon) / CELL) - 2;
      const maxC = Math.floor(Math.max(e.aLon, e.bLon) / CELL) + 2;
      for (let r = minR; r <= maxR; r++) {
        for (let c = minC; c <= maxC; c++) {
          const k = r + '_' + c;
          let list = grid.get(k);
          if (!list) { list = []; grid.set(k, list); }
          list.push(ei);
        }
      }
    }

    return { edges, grid, CELL, totalLen, startPt: spine[0], endPt: spine[spine.length - 1] };
  }

  function projectToSpine(lat, lon, spine, maxDistM) {
    const r = Math.floor(lat / spine.CELL);
    const c = Math.floor(lon / spine.CELL);
    const edgeIdxs = spine.grid.get(r + '_' + c);
    if (!edgeIdxs) return [];

    const mLat = 111320;
    const mLon = 111320 * Math.cos(lat * Math.PI / 180);
    let best1 = null;
    const hits = [];

    for (const ei of edgeIdxs) {
      const e = spine.edges[ei];
      const ax = (e.aLon - lon) * mLon, ay = (e.aLat - lat) * mLat;
      const bx = (e.bLon - lon) * mLon, by = (e.bLat - lat) * mLat;
      const dx = bx - ax, dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq < 0.01 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d <= maxDistM) {
        const projD = e.cumStart + t * e.len;
        const hit = { projD, dLine: d, tx: e.tx, ty: e.ty };
        if (!best1 || d < best1.dLine) best1 = hit;
        hits.push(hit);
      }
    }
    if (!best1) return [];

    let best2 = null;
    for (const h of hits) {
      if (Math.abs(h.projD - best1.projD) >= 2000) {
        if (!best2 || h.dLine < best2.dLine) best2 = h;
      }
    }
    return best2 ? [best1, best2] : [best1];
  }

  function buildStopPool(json) {
    const rawPool = [];
    for (const el of (json.elements || [])) {
      const t = el.tags || {};
      const lat = el.type === 'node' ? el.lat : (el.center && el.center.lat);
      const lon = el.type === 'node' ? el.lon : (el.center && el.center.lon);
      if (typeof lat !== 'number' || typeof lon !== 'number') continue;

      const name = t.name || t['naptan:CommonName'] || t['naptan:ShortCommonName'] || t.alt_name || t.description || '';
      if (!name) continue;
      const common = t['naptan:CommonName'] || '';
      const shortCommon = t['naptan:ShortCommonName'] || '';
      const landmark = t['naptan:Landmark'] || '';
      const alt = [t.alt_name, t.old_name, t.official_name, t.loc_name, t.description].filter(Boolean).join(' ');
      const indicator = t['naptan:Indicator'] || '';
      const localRef = t.local_ref || t.ref || '';
      const street = t['naptan:Street'] || t['addr:street'] || '';
      const locality = t['naptan:LocalityName'] || t['naptan:Town'] || t['addr:suburb'] || '';
      const bearing = String(t['naptan:Bearing'] || '').trim().toUpperCase();
      const rawStand = localRef || (indicator && !/\b(adj|opp|near|after|before|outside)\b/i.test(indicator) ? indicator : '');
      const fullStr = `${locality} ${name} ${common} ${shortCommon} ${landmark} ${street} ${alt}`;

      const normCore = normName(name);
      const normCommon = normName(common);
      const normStreet = normName(street);
      const normFull = normName(fullStr);
      rawPool.push({
        osmId: (el.type === 'node' ? 'n' : 'w') + el.id,
        priority: (t.highway === 'bus_stop' ? 2 : 0) + (t['naptan:AtcoCode'] ? 2 : 0) + (el.type === 'node' ? 1 : 0),
        lat: Number(lat.toFixed(6)),
        lon: Number(lon.toFixed(6)),
        name,
        stand: rawStand,
        normStand: normStand(rawStand),
        hint: extractHint(indicator),
        bearingVec: BEARING_VEC[bearing] || null,
        atco: t['naptan:AtcoCode'] || '',
        street,
        normCore,
        normCommon,
        normStreet,
        compactCore: compactName(normCore),
        compactFull: compactName(normFull),
        tokens: tokenize(name),
        fullTokens: new Set(tokenize(fullStr))
      });
    }

    rawPool.sort((a, b) => b.priority - a.priority);
    const cellDeg = 0.00025;
    const seen = new Map();
    const pool = [];
    for (const st of rawPool) {
      const r = Math.floor(st.lat / cellDeg);
      const c = Math.floor(st.lon / cellDeg);
      let dup = null;
      for (let dr = -1; dr <= 1 && !dup; dr++) {
        for (let dc = -1; dc <= 1 && !dup; dc++) {
          const bucket = seen.get((r + dr) + '_' + (c + dc));
          if (!bucket) continue;
          for (const ex of bucket) {
            if (ex.normCore === st.normCore && haversineM(ex.lat, ex.lon, st.lat, st.lon) < 15) {
              if (!ex.atco && st.atco) ex.atco = st.atco;
              if (!ex.stand && st.stand) { ex.stand = st.stand; ex.normStand = st.normStand; }
              if (!ex.bearingVec && st.bearingVec) ex.bearingVec = st.bearingVec;
              if (!ex.street && st.street) ex.street = st.street;
              dup = ex;
              break;
            }
          }
        }
      }
      if (!dup) {
        pool.push(st);
        const k = r + '_' + c;
        let bucket = seen.get(k);
        if (!bucket) { bucket = []; seen.set(k, bucket); }
        bucket.push(st);
      }
    }
    return pool;
  }

  function parseFbMeta(fbStop) {
    const raw = String(fbStop.name || '');
    const stand = fbStop.stand || extractParenStand(raw);
    const parts = raw.replace(/\(.*?\)/g, ' ').split(/[,\/]/).map(p => p.trim()).filter(Boolean);
    const coreRaw = parts.length >= 2 ? parts[parts.length - 1] : raw;
    const core = normName(coreRaw);
    const fullNorm = normName(raw);
    const tokens = tokenize(coreRaw);
    return {
      raw,
      core: core || fullNorm,
      compactCore: compactName(core || fullNorm),
      standNorm: normStand(stand),
      hint: extractHint(raw),
      tokens: tokens.length ? tokens : tokenize(raw)
    };
  }

  function computeNameScore(fbMeta, node) {
    let best = 0;
    const core = fbMeta.core;
    const cmp = fbMeta.compactCore;
    if (core) {
      if (node.normCore === core || (node.normCommon && node.normCommon === core)) best = 44;
      else if (node.normStreet && node.normStreet === core) best = 38;
      else if (core.length >= 4 && node.normCore && node.normCore.includes(core)) best = 34;
      else if (core.length >= 4 && node.normCommon && node.normCommon.includes(core)) best = 32;
      else if (node.normCore && node.normCore.length >= 4 && core.includes(node.normCore)) best = 27;
      else if (cmp.length >= 6 && node.compactFull && node.compactFull.includes(cmp)) best = 32;
      else if (node.compactCore && node.compactCore.length >= 6 && cmp.includes(node.compactCore)) best = 26;
    }
    if (fbMeta.tokens.length) {
      let hits = 0;
      for (const tok of fbMeta.tokens) {
        if (node.fullTokens.has(tok)) hits++;
      }
      if (hits > 0) {
        const frac = hits / fbMeta.tokens.length;
        const tokScore = frac * 30 + (hits >= 2 ? 6 : 0) + (frac === 1 ? 4 : 0);
        best = Math.max(best, tokScore);
      }
    }
    return best;
  }

  function scoreWithContext(fbMeta, node, hit, isFirst, isLast, startAnchor, endAnchor) {
    const nameScore = computeNameScore(fbMeta, node);
    const standExact = Boolean(fbMeta.standNorm && node.normStand && node.normStand === fbMeta.standNorm);
    if (nameScore < 16 && !(standExact && nameScore >= 8)) return -1;

    let sc = nameScore;
    if (fbMeta.standNorm && node.normStand) {
      if (standExact) sc += 32;
      else if (fbMeta.standNorm.length >= 2 && (node.normStand.includes(fbMeta.standNorm) || fbMeta.standNorm.includes(node.normStand))) sc += 10;
      else sc -= 6;
    }
    if (fbMeta.hint && node.hint && fbMeta.hint === node.hint) sc += 5;

    if (hit) {
      sc += Math.max(0, 6 - hit.dLine / 50);
      if (node.bearingVec) {
        const dot = node.bearingVec[0] * hit.tx + node.bearingVec[1] * hit.ty;
        if (dot > 0.35) sc += 5;
        else if (dot < -0.35) sc -= 4;
      }
    }

    if (isFirst) {
      const dA = haversineM(startAnchor.lat, startAnchor.lon, node.lat, node.lon);
      if (dA < 600) sc += 10;
      else if (dA < 1400) sc += 5;
      else if (dA > 3500) sc -= 12;
    } else if (isLast) {
      const dB = haversineM(endAnchor.lat, endAnchor.lon, node.lat, node.lon);
      if (dB < 600) sc += 10;
      else if (dB < 1400) sc += 5;
      else if (dB > 3500) sc -= 12;
    }
    return sc;
  }

  function alignStopsToSpine(fbStops, pool, spine, maxDistM, startAnchor, endAnchor) {
    const N = fbStops.length;
    if (!N || !pool.length || !spine) {
      return { results: new Array(N).fill(null), matchedCount: 0, orderViolations: 0 };
    }
    const metas = fbStops.map(parseFbMeta);

    const projCache = [];
    for (const n of pool) {
      const hits = projectToSpine(n.lat, n.lon, spine, maxDistM);
      if (hits.length) {
        for (const h of hits) projCache.push({ node: n, hit: h });
      }
    }
    const termStartNodes = pool.filter(n => haversineM(n.lat, n.lon, startAnchor.lat, startAnchor.lon) <= 750);
    const termEndNodes = pool.filter(n => haversineM(n.lat, n.lon, endAnchor.lat, endAnchor.lon) <= 750);

    const avgSpacing = Math.max(200, Math.min(3200, spine.totalLen / Math.max(N - 1, 1)));
    const K_MAX = 14;

    const states = new Array(N);
    for (let i = 0; i < N; i++) {
      const isFirst = i === 0;
      const isLast = i === N - 1;
      const list = [];
      const seenKey = new Set();

      const evalList = (isFirst ? termStartNodes : (isLast ? termEndNodes : null));
      if (evalList) {
        for (const n of evalList) {
          const fakeHit = { projD: isFirst ? 0 : spine.totalLen, dLine: 0, tx: 0, ty: 0 };
          const sc = scoreWithContext(metas[i], n, fakeHit, isFirst, isLast, startAnchor, endAnchor);
          if (sc >= 18) {
            const k = n.osmId + '_t';
            if (!seenKey.has(k)) { seenKey.add(k); list.push({ node: n, projD: fakeHit.projD, baseScore: sc }); }
          }
        }
      }

      for (const pc of projCache) {
        const sc = scoreWithContext(metas[i], pc.node, pc.hit, isFirst, isLast, startAnchor, endAnchor);
        if (sc >= 18) {
          const k = pc.node.osmId + '_' + Math.round(pc.hit.projD / 500);
          if (!seenKey.has(k)) { seenKey.add(k); list.push({ node: pc.node, projD: pc.hit.projD, baseScore: sc }); }
        }
      }

      list.sort((a, b) => b.baseScore - a.baseScore);
      states[i] = list.slice(0, K_MAX);
    }

    const dp = new Array(N);
    let bestGlobal = { score: -Infinity, i: -1, k: -1 };

    for (let i = 0; i < N; i++) {
      const cands = states[i];
      dp[i] = new Array(cands.length);
      for (let k = 0; k < cands.length; k++) {
        const cur = cands[k];
        let bestScore = cur.baseScore;
        let prevI = -1, prevK = -1;

        for (let j = i - 1; j >= 0; j--) {
          const pCands = states[j];
          const stepGap = i - j;
          for (let m = 0; m < pCands.length; m++) {
            const prev = pCands[m];
            if (prev.node.osmId === cur.node.osmId && stepGap < 12) continue;
            const deltaD = cur.projD - prev.projD;
            if (deltaD < -220) continue;

            let trans = 0;
            if (deltaD < -40) trans -= 14;
            const expected = stepGap * avgSpacing;
            if (deltaD > Math.max(2600, expected * 3.8)) {
              trans -= Math.min(20, (deltaD - Math.max(2600, expected * 3.8)) / 450);
            } else if (stepGap === 1 && deltaD >= 40 && deltaD <= expected * 2.2) {
              trans += 4;
            }
            const candTotal = dp[j][m].score + trans + cur.baseScore;
            if (candTotal > bestScore) {
              bestScore = candTotal;
              prevI = j;
              prevK = m;
            }
          }
        }
        dp[i][k] = { score: bestScore, prevI, prevK };
        if (bestScore > bestGlobal.score) bestGlobal = { score: bestScore, i, k };
      }
    }

    const results = new Array(N).fill(null);
    const chosenProj = new Array(N).fill(-1);
    const usedIds = new Map();
    let ci = bestGlobal.i, ck = bestGlobal.k;
    while (ci !== -1 && ck !== -1) {
      const st = states[ci][ck];
      const existing = usedIds.get(st.node.osmId);
      if (!existing || Math.abs(existing.idx - ci) >= 12) {
        results[ci] = st.node;
        chosenProj[ci] = st.projD;
        usedIds.set(st.node.osmId, { idx: ci, score: st.baseScore });
      }
      const back = dp[ci][ck];
      ci = back.prevI;
      ck = back.prevK;
    }

    let matchedCount = 0, orderViolations = 0, lastP = -1;
    for (let i = 0; i < N; i++) {
      if (results[i]) {
        matchedCount++;
        if (lastP >= 0 && chosenProj[i] < lastP - 220) orderViolations++;
        lastP = chosenProj[i];
      }
    }
    return { results, matchedCount, orderViolations };
  }

  function buildAnchorSpine(fbStops, pool, startAnchor, endAnchor) {
    const N = fbStops.length;
    const minLat = Math.min(startAnchor.lat, endAnchor.lat) - 0.04;
    const maxLat = Math.max(startAnchor.lat, endAnchor.lat) + 0.04;
    const minLon = Math.min(startAnchor.lon, endAnchor.lon) - 0.06;
    const maxLon = Math.max(startAnchor.lon, endAnchor.lon) + 0.06;
    const boxPool = pool.filter(n => n.lat >= minLat && n.lat <= maxLat && n.lon >= minLon && n.lon <= maxLon);
    const metas = fbStops.map(parseFbMeta);

    const anchors = [];
    let startNode = null, startBest = 14;
    for (const n of boxPool) {
      const d = haversineM(n.lat, n.lon, startAnchor.lat, startAnchor.lon);
      if (d > 2500) continue;
      let sc = computeNameScore(metas[0], n);
      if (sc < 14) continue;
      if (metas[0].standNorm && n.normStand === metas[0].standNorm) sc += 25;
      sc += Math.max(0, 12 - d / 200);
      if (sc > startBest) { startBest = sc; startNode = n; }
    }
    anchors.push({ idx: 0, pt: startNode || startAnchor });

    for (let i = 1; i < N - 1; i++) {
      if (metas[i].tokens.length < 2 && metas[i].compactCore.length < 8 && !metas[i].standNorm) continue;
      let best = null, bestSc = 32, secondSc = 0;
      for (const n of boxPool) {
        let sc = computeNameScore(metas[i], n);
        if (sc < 28) continue;
        if (metas[i].standNorm && n.normStand === metas[i].standNorm) sc += 25;
        if (sc > bestSc) { secondSc = bestSc; bestSc = sc; best = n; }
        else if (sc > secondSc) secondSc = sc;
      }
      if (best && (bestSc - secondSc >= 8 || bestSc >= 55)) {
        anchors.push({ idx: i, pt: best });
      }
    }

    let endNode = null, endBest = 14;
    for (const n of boxPool) {
      const d = haversineM(n.lat, n.lon, endAnchor.lat, endAnchor.lon);
      if (d > 3000) continue;
      let sc = computeNameScore(metas[N - 1], n);
      if (sc < 14) continue;
      if (metas[N - 1].standNorm && n.normStand === metas[N - 1].standNorm) sc += 25;
      sc += Math.max(0, 12 - d / 220);
      if (sc > endBest) { endBest = sc; endNode = n; }
    }
    anchors.push({ idx: N - 1, pt: endNode || endAnchor });

    const cleaned = [anchors[0]];
    for (let k = 1; k < anchors.length - 1; k++) {
      const prev = cleaned[cleaned.length - 1].pt;
      const cur = anchors[k].pt;
      const next = anchors[k + 1].pt;
      const direct = haversineM(prev.lat, prev.lon, next.lat, next.lon);
      const via = haversineM(prev.lat, prev.lon, cur.lat, cur.lon) + haversineM(cur.lat, cur.lon, next.lat, next.lon);
      if (via <= direct * 1.65 + 3200) cleaned.push(anchors[k]);
    }
    cleaned.push(anchors[anchors.length - 1]);

    const pts = cleaned.map(a => [a.pt.lat, a.pt.lon]);
    return { spine: buildDirectedSpine([pts], startAnchor, endAnchor), anchorCount: cleaned.length, boxPool };
  }

  function mergeResultsToStops(fbStops, results) {
    let matchedCount = 0;
    const unmatchedSample = [];
    const merged = fbStops.map((fb, i) => {
      const m = results[i];
      if (m) {
        matchedCount++;
        return {
          name: fb.name,
          stand: fb.stand || m.stand || '',
          atco: m.atco || fb.atco || '',
          street: m.street || fb.street || '',
          lat: m.lat,
          lon: m.lon,
          timing: Boolean(fb.timing),
          matched: true,
          osmId: m.osmId
        };
      }
      if (unmatchedSample.length < 6) unmatchedSample.push(fb.name);
      return {
        name: fb.name,
        stand: fb.stand || '',
        atco: fb.atco || '',
        street: fb.street || '',
        lat: null,
        lon: null,
        timing: Boolean(fb.timing),
        matched: false,
        osmId: ''
      };
    });
    return { stops: merged, matchedCount, unmatchedSample };
  }

  async function snapWithOSRM(stops) {
    const gps = (stops || []).filter(s => typeof s.lat === 'number' && typeof s.lon === 'number');
    if (gps.length < 2) return [];
    const maxPts = 80;
    const sampled = [];
    if (gps.length <= maxPts) sampled.push(...gps);
    else {
      const step = (gps.length - 1) / (maxPts - 1);
      for (let i = 0; i < maxPts; i++) sampled.push(gps[Math.round(i * step)]);
      sampled[sampled.length - 1] = gps[gps.length - 1];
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
    const attempts = [];
    const hostsUsed = new Set();

    if (onStatus) onStatus('Fetching OSM route lines…');
    let relJson = { elements: [] }, osmBase = '';
    try {
      const res = await fetchFirstGoodMirror(buildCombinedQuery(), 'relations', 35000, attempts);
      relJson = res.json;
      hostsUsed.add(res.host);
      osmBase = (relJson.osm3s && relJson.osm3s.timestamp_osm_base) || '';
    } catch (err) {
      attempts.push(`relations FAILED: ${err.message}`);
    }
    const parsed = parseOverpassRelations(relJson, Array.from(hostsUsed).join(', '));
    const routes = parsed.routes;
    const rejectedRels = parsed.rejectedRels || [];

    if (onStatus) onStatus('Waiting 2s before fetching NaPTAN bus stops…');
    await sleep(2000);

    if (onStatus) onStatus('Downloading real GPS bus stops & platforms…');
    let stopPool = [];
    try {
      const res = await fetchFirstGoodMirror(buildBusStopsQuery(), 'bus_stops', 45000, attempts);
      hostsUsed.add(res.host);
      stopPool = buildStopPool(res.json);
      attempts.push(`stopPool deduped named stops/platforms: ${stopPool.length}`);
    } catch (err) {
      attempts.push(`bus_stops FAILED: ${err.message}`);
    }

    for (const ref of window.ROUTE_ORDER) {
      const rOut = routes[ref].outbound;
      const rIn = routes[ref].inbound;
      if (rOut && rOut.segments && rOut.segments.length && !rIn) {
        routes[ref].inbound = {
          relId: rOut.relId, from: rOut.to, to: rOut.from, operator: rOut.operator,
          stops: [], segments: rOut.segments,
          geometrySource: 'osm_shared', stopSource: 'none'
        };
      } else if (rIn && rIn.segments && rIn.segments.length && !rOut) {
        routes[ref].outbound = {
          relId: rIn.relId, from: rIn.to, to: rIn.from, operator: rIn.operator,
          stops: [], segments: rIn.segments,
          geometrySource: 'osm_shared', stopSource: 'none'
        };
      }
    }

    const unmatchedReport = [];
    const orderStats = [];
    for (const ref of window.ROUTE_ORDER) {
      const fb = window.ROUTES_FALLBACK[ref] || {};
      const hub = OUTER_HUBS[ref] || WALSALL;
      for (const dir of ['outbound', 'inbound']) {
        if (!routes[ref][dir]) {
          routes[ref][dir] = {
            relId: null, from: '', to: '', operator: 'National Express West Midlands',
            stops: [], segments: [], geometrySource: 'none', stopSource: 'none'
          };
        }
        const entry = routes[ref][dir];
        if (entry.stopSource === 'osm_rel' && entry.stops.length >= 4) continue;
        const fbStops = fb[dir] || [];
        if (!stopPool.length || !fbStops.length) continue;

        const startAnchor = dir === 'outbound' ? BHAM : hub;
        const endAnchor = dir === 'outbound' ? hub : BHAM;

        if (entry.segments && entry.segments.length) {
          const spine = buildDirectedSpine(entry.segments, startAnchor, endAnchor);
          const aligned = alignStopsToSpine(fbStops, stopPool, spine, 260, startAnchor, endAnchor);
          const m = mergeResultsToStops(fbStops, aligned.results);
          entry.stops = m.stops;
          entry.stopSource = m.matchedCount > 0 ? 'osm_stop_match' : 'none';
          orderStats.push(`${ref}/${dir[0]}: ${m.matchedCount}/${fbStops.length} (rev=${aligned.orderViolations})`);
          if (m.unmatchedSample.length) {
            unmatchedReport.push(`${ref} ${dir[0]} (${m.matchedCount}/${fbStops.length}): ${m.unmatchedSample.join(' | ')}`);
          }
        } else {
          const rough = buildAnchorSpine(fbStops, stopPool, startAnchor, endAnchor);
          const aligned = alignStopsToSpine(fbStops, rough.boxPool, rough.spine, 950, startAnchor, endAnchor);
          const m = mergeResultsToStops(fbStops, aligned.results);
          entry.stops = m.stops;
          entry.stopSource = m.matchedCount > 0 ? 'osm_stop_match' : 'none';
          orderStats.push(`${ref}/${dir[0]} pass1: ${m.matchedCount}/${fbStops.length} (anchors=${rough.anchorCount})`);
        }
      }
    }

    let osrmCalls = 0;
    for (const ref of window.ROUTE_ORDER) {
      const fb = window.ROUTES_FALLBACK[ref] || {};
      const hub = OUTER_HUBS[ref] || WALSALL;
      for (const dir of ['outbound', 'inbound']) {
        const r = routes[ref][dir];
        const gpsCount = (r.stops || []).filter(s => typeof s.lat === 'number' && typeof s.lon === 'number').length;
        if (r.geometrySource !== 'osm' && r.geometrySource !== 'osm_shared' && gpsCount >= 2) {
          if (osrmCalls > 0) await sleep(850);
          osrmCalls++;
          if (onStatus) onStatus(`Snapping ${ref} (${dir}) to roads via OSRM…`);
          const snapped = await snapWithOSRM(r.stops);
          if (snapped.length) {
            r.segments = snapped;
            r.geometrySource = 'osrm';
            attempts.push(`OSRM ${ref} ${dir} pass1: OK (${snapped[0].length} pts from ${gpsCount} stops)`);

            const fbStops = fb[dir] || [];
            const startAnchor = dir === 'outbound' ? BHAM : hub;
            const endAnchor = dir === 'outbound' ? hub : BHAM;
            const spine = buildDirectedSpine(snapped, startAnchor, endAnchor);
            const aligned2 = alignStopsToSpine(fbStops, stopPool, spine, 300, startAnchor, endAnchor);
            const m2 = mergeResultsToStops(fbStops, aligned2.results);
            if (m2.matchedCount >= gpsCount) {
              r.stops = m2.stops;
              r.stopSource = 'osm_stop_match';
              orderStats.push(`${ref}/${dir[0]} pass2(osrm): ${m2.matchedCount}/${fbStops.length} (rev=${aligned2.orderViolations})`);
              if (m2.matchedCount >= gpsCount + 2) {
                await sleep(850);
                osrmCalls++;
                if (onStatus) onStatus(`Refining ${ref} (${dir}) line with ${m2.matchedCount} stops…`);
                const snapped2 = await snapWithOSRM(r.stops);
                if (snapped2.length) {
                  r.segments = snapped2;
                  attempts.push(`OSRM ${ref} ${dir} pass2: OK (${snapped2[0].length} pts from ${m2.matchedCount} stops)`);
                }
              }
              if (m2.unmatchedSample.length) {
                unmatchedReport.push(`${ref} ${dir[0]} (${m2.matchedCount}/${fbStops.length}): ${m2.unmatchedSample.join(' | ')}`);
              }
            } else {
              const prevUnmatched = (r.stops || []).filter(s => !s.matched).slice(0, 6).map(s => s.name);
              if (prevUnmatched.length) {
                unmatchedReport.push(`${ref} ${dir[0]} (${gpsCount}/${fbStops.length}): ${prevUnmatched.join(' | ')}`);
              }
            }
          } else {
            attempts.push(`OSRM ${ref} ${dir}: FAILED`);
          }
        }
      }
    }

    const bhamSample = stopPool
      .filter(n => haversineM(n.lat, n.lon, BHAM.lat, BHAM.lon) <= 320)
      .slice(0, 12).map(n => n.name + (n.stand ? `(${n.stand})` : ''));
    const walsallSample = stopPool
      .filter(n => haversineM(n.lat, n.lon, WALSALL.lat, WALSALL.lon) <= 320)
      .slice(0, 10).map(n => n.name + (n.stand ? `(${n.stand})` : ''));

    const totalGps = window.ROUTE_ORDER.reduce((sum, ref) =>
      sum + ['outbound', 'inbound'].reduce((s2, d) =>
        s2 + ((routes[ref][d].stops || []).filter(st => typeof st.lat === 'number').length), 0), 0);
    const totalSegs = window.ROUTE_ORDER.reduce((sum, ref) =>
      sum + ['outbound', 'inbound'].reduce((s2, d) =>
        s2 + ((routes[ref][d].segments && routes[ref][d].segments.length) ? 1 : 0), 0), 0);

    if (totalSegs === 0 && totalGps === 0) {
      throw new Error(`No OSM lines or bus stops loaded. ${attempts.slice(0, 4).join(' | ')}`);
    }

    const result = {
      cacheVersion: CACHE_VERSION,
      syncedAt: new Date().toISOString(),
      osmBase,
      sourceHost: Array.from(hostsUsed).join(', ') || 'overpass',
      routes,
      debug: {
        stopPoolCount: stopPool.length,
        attempts,
        rejectedRels,
        orderStats,
        unmatched: unmatchedReport,
        bhamSample,
        walsallSample
      }
    };
    const saved = await idbSet(CACHE_KEY, result);
    if (!saved) console.warn('Could not persist OSM cache');
    return result;
  }

  function sliceX51AtWalsall(stops, segments) {
    return { stops: stops || [], segments: segments || [] };
  }

  window.OsmSync = {
    BHAM, WALSALL, CANNOCK, CACHE_VERSION, haversineM, normName,
    loadCache: () => idbGet(CACHE_KEY),
    saveCache: (data) => idbSet(CACHE_KEY, data),
    clearCache: idbClear,
    syncAll, sliceX51AtWalsall
  };
})();
