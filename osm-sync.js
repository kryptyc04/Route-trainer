(function () {
  const DB_NAME = 'WalsallRoutesV5DB';
  const DB_STORE = 'cache';
  const CACHE_KEY = 'osm_routes_v5';

  const BHAM = { lat: 52.4823, lon: -1.8926 };
  const WALSALL = { lat: 52.5854, lon: -1.9826 };
  const CANNOCK = { lat: 52.6907, lon: -2.0311 };
  const BROWNHILLS = { lat: 52.6333, lon: -1.9333 };
  const ALDRIDGE = { lat: 52.6049, lon: -1.9149 };
  const STREETLY = { lat: 52.5833, lon: -1.8833 };

  const OUTER_HUBS = {
    '51': WALSALL,
    'X51': CANNOCK,
    '936': WALSALL,
    '937': BROWNHILLS,
    '997': WALSALL,
    '998': STREETLY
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
    return `[out:json][timeout:40];
node["highway"="bus_stop"](${STOP_BBOX});
out body;`;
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
      .replace(/\(.*?\)/g, ' ')
      .replace(/\b(stop|stand|adj|opp|o\/s|outside|adjacent|opposite|near|after|before|nr|the|bus|station)\b/g, ' ')
      .replace(/\brd\b/g, 'road')
      .replace(/\bst\b/g, 'street')
      .replace(/\bave\b/g, 'avenue')
      .replace(/\bdr\b/g, 'drive')
      .replace(/\bsq\b/g, 'square')
      .replace(/\bln\b/g, 'lane')
      .replace(/\bcl\b/g, 'close')
      .replace(/\bcres\b/g, 'crescent')
      .replace(/\bctr\b/g, 'centre')
      .replace(/\bhosp\b/g, 'hospital')
      .replace(/\bpk\b/g, 'park')
      .replace(/\bgn\b/g, 'green')
      .replace(/\brail\b/g, 'railway')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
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
    const STOPWORDS = new Set(['road', 'street', 'lane', 'drive', 'avenue', 'close', 'way', 'crescent', 'place', 'court', 'row', 'hill', 'and', 'at', 'of', 'on', 'by', 'to', 'in']);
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

    for (const rel of rels) {
      const tags = rel.tags || {};
      if (tags.type === 'route_master') continue;
      const refTokens = String(tags.ref || '').split(';').map(t => t.trim().toUpperCase()).filter(Boolean);
      const matchedRefs = refTokens.filter(t => Boolean(candidates[t]));
      if (!matchedRefs.length) continue;

      const stops = extractOrderedStops(rel.members, nodeMap, wayPlatMap);
      const segments = extractRoadSegments(rel.members);
      if (!nearCorridor(stops, segments)) continue;

      for (const refRaw of matchedRefs) {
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
    return { routes, osmBase: (json.osm3s && json.osm3s.timestamp_osm_base) || '', sourceHost, relCount: rels.length };
  }

  function buildSegmentGrid(segments) {
    const CELL = 0.003;
    const grid = new Map();
    for (const seg of (segments || [])) {
      for (let i = 0; i < seg.length - 1; i++) {
        const a = seg[i], b = seg[i + 1];
        const minR = Math.floor(Math.min(a[0], b[0]) / CELL) - 1;
        const maxR = Math.floor(Math.max(a[0], b[0]) / CELL) + 1;
        const minC = Math.floor(Math.min(a[1], b[1]) / CELL) - 1;
        const maxC = Math.floor(Math.max(a[1], b[1]) / CELL) + 1;
        const edge = [a[0], a[1], b[0], b[1]];
        for (let r = minR; r <= maxR; r++) {
          for (let c = minC; c <= maxC; c++) {
            const k = r + '_' + c;
            let list = grid.get(k);
            if (!list) { list = []; grid.set(k, list); }
            list.push(edge);
          }
        }
      }
    }
    return { CELL, grid };
  }

  function pointToSegDistM(lat, lon, aLat, aLon, bLat, bLon) {
    const mLat = 111320;
    const mLon = 111320 * Math.cos(lat * Math.PI / 180);
    const ax = (aLon - lon) * mLon, ay = (aLat - lat) * mLat;
    const bx = (bLon - lon) * mLon, by = (bLat - lat) * mLat;
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 0.01) return Math.hypot(ax, ay);
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    return Math.hypot(ax + t * dx, ay + t * dy);
  }

  function distToGridM(lat, lon, segGrid) {
    const r = Math.floor(lat / segGrid.CELL);
    const c = Math.floor(lon / segGrid.CELL);
    const list = segGrid.grid.get(r + '_' + c);
    if (!list) return Infinity;
    let best = Infinity;
    for (const e of list) {
      const d = pointToSegDistM(lat, lon, e[0], e[1], e[2], e[3]);
      if (d < best) best = d;
    }
    return best;
  }

  function buildStopPool(json) {
    const pool = [];
    for (const el of (json.elements || [])) {
      if (el.type !== 'node' || typeof el.lat !== 'number' || typeof el.lon !== 'number') continue;
      const t = el.tags || {};
      const name = t.name || t['naptan:CommonName'] || t.description || '';
      if (!name) continue;
      const indicator = t['naptan:Indicator'] || '';
      const localRef = t.local_ref || t.ref || '';
      const street = t['naptan:Street'] || t['addr:street'] || '';
      const locality = t['naptan:LocalityName'] || t['naptan:Town'] || t['addr:suburb'] || '';
      const rawStand = localRef || (indicator && !/\b(adj|opp|near|after|before|outside)\b/i.test(indicator) ? indicator : '');
      const fullStr = `${locality} ${name} ${street}`;
      pool.push({
        osmId: 'n' + el.id,
        lat: Number(el.lat.toFixed(6)),
        lon: Number(el.lon.toFixed(6)),
        name,
        stand: rawStand,
        normStand: normStand(rawStand),
        hint: extractHint(indicator),
        atco: t['naptan:AtcoCode'] || '',
        street,
        normCore: normName(name),
        normFull: normName(fullStr),
        tokens: tokenize(name),
        fullTokens: new Set(tokenize(fullStr))
      });
    }
    return pool;
  }

  function scoreCandidate(fbStop, fbMeta, node, usedIds) {
    let nameScore = 0;
    const core = fbMeta.core;
    if (node.normCore && core) {
      if (node.normCore === core) nameScore = 40;
      else if (core.length >= 4 && node.normCore.includes(core)) nameScore = 30;
      else if (node.normCore.length >= 4 && core.includes(node.normCore)) nameScore = 26;
    }
    if (fbMeta.tokens.length) {
      let hits = 0;
      for (const tok of fbMeta.tokens) {
        if (node.fullTokens.has(tok)) hits++;
      }
      const frac = hits / fbMeta.tokens.length;
      if (hits === 0 && nameScore === 0) return -1;
      nameScore = Math.max(nameScore, frac * 28 + (hits >= 2 ? 6 : 0));
      if (nameScore < 14 && !(fbMeta.standNorm && node.normStand === fbMeta.standNorm)) return -1;
    } else if (nameScore === 0) {
      return -1;
    }

    let score = nameScore;
    if (fbMeta.standNorm && node.normStand) {
      if (node.normStand === fbMeta.standNorm) score += 35;
      else if (fbMeta.standNorm.length >= 2 && (node.normStand.includes(fbMeta.standNorm) || fbMeta.standNorm.includes(node.normStand))) score += 10;
      else score -= 8;
    }
    if (fbMeta.hint && node.hint && fbMeta.hint === node.hint) score += 6;
    if (usedIds.has(node.osmId)) score -= 24;
    return score;
  }

  function parseFbMeta(fbStop) {
    const raw = String(fbStop.name || '');
    const stand = fbStop.stand || extractParenStand(raw);
    const parts = raw.replace(/\(.*?\)/g, ' ').split(/[,\/]/).map(p => p.trim()).filter(Boolean);
    const core = normName(parts.length >= 2 ? parts[parts.length - 1] : raw);
    const tokens = tokenize(raw);
    return {
      raw,
      core: core || normName(raw),
      standNorm: normStand(stand),
      hint: extractHint(raw),
      tokens
    };
  }

  function matchStopsToPool(fbStops, pool, segments, ref, dir) {
    if (!fbStops || !fbStops.length || !pool.length) return { stops: fbStops || [], matchedCount: 0, unmatchedSample: [] };
    const startAnchor = dir === 'outbound' ? BHAM : (OUTER_HUBS[ref] || WALSALL);
    const endAnchor = dir === 'outbound' ? (OUTER_HUBS[ref] || WALSALL) : BHAM;
    const metas = fbStops.map(parseFbMeta);
    const results = new Array(fbStops.length).fill(null);
    const usedIds = new Set();

    if (segments && segments.length) {
      const segGrid = buildSegmentGrid(segments);
      const corridor = [];
      for (const n of pool) {
        const dLine = distToGridM(n.lat, n.lon, segGrid);
        if (dLine <= 135) corridor.push({ node: n, dLine });
      }
      const termStart = pool.filter(n => haversineM(n.lat, n.lon, startAnchor.lat, startAnchor.lon) <= 450)
                            .map(node => ({ node, dLine: 0 }));
      const termEnd = pool.filter(n => haversineM(n.lat, n.lon, endAnchor.lat, endAnchor.lon) <= 450)
                          .map(node => ({ node, dLine: 0 }));

      for (let i = 0; i < fbStops.length; i++) {
        const isFirst = i === 0;
        const isLast = i === fbStops.length - 1;
        const cands = isFirst ? [...termStart, ...corridor] : (isLast ? [...termEnd, ...corridor] : corridor);
        let best = null, bestScore = 15;
        const prev = i > 0 ? results[i - 1] : null;
        for (const c of cands) {
          let sc = scoreCandidate(fbStops[i], metas[i], c.node, usedIds);
          if (sc < 0) continue;
          sc += Math.max(0, 6 - c.dLine / 25);
          if (prev) {
            const dPrev = haversineM(prev.lat, prev.lon, c.node.lat, c.node.lon);
            if (dPrev < 1200) sc += 5;
            else if (dPrev < 2500) sc += 2;
            else if (dPrev > 5500) sc -= 12;
          } else if (isFirst) {
            const dA = haversineM(startAnchor.lat, startAnchor.lon, c.node.lat, c.node.lon);
            if (dA < 600) sc += 8;
          }
          if (sc > bestScore) { bestScore = sc; best = c.node; }
        }
        if (best) {
          results[i] = best;
          usedIds.add(best.osmId);
        }
      }
    } else {
      for (let i = 0; i < fbStops.length; i++) {
        const isFirst = i === 0;
        const isLast = i === fbStops.length - 1;
        if (isFirst || isLast) {
          const anchor = isFirst ? startAnchor : endAnchor;
          let best = null, bestScore = 12;
          for (const n of pool) {
            const dA = haversineM(anchor.lat, anchor.lon, n.lat, n.lon);
            if (dA > 1400) continue;
            let sc = scoreCandidate(fbStops[i], metas[i], n, usedIds);
            if (sc < 0) continue;
            sc += Math.max(0, 14 - dA / 100);
            if (sc > bestScore) { bestScore = sc; best = n; }
          }
          if (best) { results[i] = best; usedIds.add(best.osmId); }
        }
      }

      const p0 = results[0] || startAnchor;
      const pN = results[fbStops.length - 1] || endAnchor;
      const baseD = haversineM(p0.lat, p0.lon, pN.lat, pN.lon);
      for (let i = 1; i < fbStops.length - 1; i++) {
        if (results[i]) continue;
        if (metas[i].tokens.length < 2 && !metas[i].standNorm) continue;
        let best = null, bestScore = 30, secondBest = 0;
        for (const n of pool) {
          if (haversineM(p0.lat, p0.lon, n.lat, n.lon) + haversineM(n.lat, n.lon, pN.lat, pN.lon) > baseD * 1.45 + 2500) continue;
          const sc = scoreCandidate(fbStops[i], metas[i], n, usedIds);
          if (sc > bestScore) { secondBest = bestScore; bestScore = sc; best = n; }
          else if (sc > secondBest) secondBest = sc;
        }
        if (best && (bestScore >= 38 || bestScore - secondBest >= 6)) {
          results[i] = best;
          usedIds.add(best.osmId);
        }
      }

      for (let i = 0; i < fbStops.length; i++) {
        if (results[i]) continue;
        let prev = p0, prevIdx = 0;
        for (let j = i - 1; j >= 0; j--) { if (results[j]) { prev = results[j]; prevIdx = j; break; } }
        let next = pN, nextIdx = fbStops.length - 1;
        for (let j = i + 1; j < fbStops.length; j++) { if (results[j]) { next = results[j]; nextIdx = j; break; } }

        const spanD = haversineM(prev.lat, prev.lon, next.lat, next.lon);
        const frac = (nextIdx > prevIdx) ? (i - prevIdx) / (nextIdx - prevIdx) : 0.5;
        const estLat = prev.lat + (next.lat - prev.lat) * frac;
        const estLon = prev.lon + (next.lon - prev.lon) * frac;
        const maxEll = spanD * 1.45 + 1600;

        let best = null, bestScore = 15;
        for (const n of pool) {
          if (haversineM(prev.lat, prev.lon, n.lat, n.lon) + haversineM(n.lat, n.lon, next.lat, next.lon) > maxEll) continue;
          let sc = scoreCandidate(fbStops[i], metas[i], n, usedIds);
          if (sc < 0) continue;
          const dEst = haversineM(estLat, estLon, n.lat, n.lon);
          sc += Math.max(0, 8 - dEst / 250);
          if (sc > bestScore) { bestScore = sc; best = n; }
        }
        if (best) { results[i] = best; usedIds.add(best.osmId); }
      }
    }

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
      if (unmatchedSample.length < 5) unmatchedSample.push(fb.name);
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
    const maxPts = 85;
    const sampled = [];
    if (gps.length <= maxPts) sampled.push(...gps);
    else {
      const step = (gps.length - 1) / (maxPts - 1);
      for (let i = 0; i < maxPts; i++) sampled.push(gps[Math.round(i * step)]);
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

    if (onStatus) onStatus('Waiting 2s before fetching NaPTAN bus stops…');
    await sleep(2000);

    if (onStatus) onStatus('Downloading real GPS bus stops…');
    let stopPool = [];
    try {
      const res = await fetchFirstGoodMirror(buildBusStopsQuery(), 'bus_stops', 45000, attempts);
      hostsUsed.add(res.host);
      stopPool = buildStopPool(res.json);
      attempts.push(`stopPool usable named nodes: ${stopPool.length}`);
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
    for (const ref of window.ROUTE_ORDER) {
      const fb = window.ROUTES_FALLBACK[ref] || {};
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
        if (stopPool.length && fbStops.length) {
          const m = matchStopsToPool(fbStops, stopPool, entry.segments, ref, dir);
          entry.stops = m.stops;
          entry.stopSource = m.matchedCount > 0 ? 'osm_stop_match' : 'none';
          if (m.unmatchedSample.length) {
            unmatchedReport.push(`${ref} ${dir[0]} (${m.matchedCount}/${fbStops.length}): ${m.unmatchedSample.join(' | ')}`);
          }
        }
      }
    }

    let osrmCalls = 0;
    for (const ref of window.ROUTE_ORDER) {
      for (const dir of ['outbound', 'inbound']) {
        const r = routes[ref][dir];
        const gpsCount = (r.stops || []).filter(s => typeof s.lat === 'number' && typeof s.lon === 'number').length;
        if (r.geometrySource !== 'osm' && r.geometrySource !== 'osm_shared' && gpsCount >= 2) {
          if (osrmCalls > 0) await sleep(800);
          osrmCalls++;
          if (onStatus) onStatus(`Snapping ${ref} (${dir}) to roads via OSRM…`);
          const snapped = await snapWithOSRM(r.stops);
          if (snapped.length) {
            r.segments = snapped;
            r.geometrySource = 'osrm';
            attempts.push(`OSRM ${ref} ${dir}: OK (${snapped[0].length} pts from ${gpsCount} stops)`);
          } else {
            attempts.push(`OSRM ${ref} ${dir}: FAILED`);
          }
        }
      }
    }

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
      syncedAt: new Date().toISOString(),
      osmBase,
      sourceHost: Array.from(hostsUsed).join(', ') || 'overpass',
      routes,
      debug: {
        stopPoolCount: stopPool.length,
        attempts,
        unmatched: unmatchedReport
      }
    };
    const saved = await idbSet(CACHE_KEY, result);
    if (!saved) console.warn('Could not persist OSM cache');
    return result;
  }

  function sliceX51AtWalsall(stops, segments, dir) {
    const gpsStops = (stops || []).filter(s => typeof s.lat === 'number' && typeof s.lon === 'number');
    if (!gpsStops.length) {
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
      return { stops: stops || [], segments: subSegs.length ? subSegs : (segments || []) };
    }
    let wIdx = -1, bestD = Infinity;
    (stops || []).forEach((s, i) => {
      if (typeof s.lat !== 'number' || typeof s.lon !== 'number') return;
      const d = haversineM(s.lat, s.lon, WALSALL.lat, WALSALL.lon);
      if (d < bestD && (d < 500 || /walsall bus station/i.test(s.name))) { bestD = d; wIdx = i; }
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
    BHAM, WALSALL, CANNOCK, haversineM, normName,
    loadCache: () => idbGet(CACHE_KEY),
    saveCache: (data) => idbSet(CACHE_KEY, data),
    clearCache: idbClear,
    syncAll, sliceX51AtWalsall
  };
})();
