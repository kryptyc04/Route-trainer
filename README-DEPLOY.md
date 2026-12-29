# Walsall City Route Trainer — v5 PWA (Exact OSM Roads + Full Stop Lists)

## What Changed (v4 → v5)
1. **ALL real bus stops instead of 7 "hubs"** — Every route (`51`, `X51`, `936`, `937`, `997`, `998`) shows all individual bus stops in both **Outbound** and **Inbound** directions with Stand/Stop letters, timing point flags, search, and learned checkboxes.
2. **TRUE road-following route lines (zero lines through houses)** — Fetches official OpenStreetMap bus route relation `way` geometries via Overpass API (`overpass-api.de`, automatic failover to `overpass.private.coffee`) in one combined POST request, stitches road segments strictly within 45m (never drawing diagonal jumps across houses), and falls back to OSRM road-snapping (`router.project-osrm.org`) if any relation has missing way geometry.
3. **Permanent offline cache** — Stores synced exact road geometry & GPS stops in IndexedDB so it works offline after one sync on Wi-Fi or 4G.
4. **Fixed clipped `998` pill & wrapped `Topo` button** — All 7 route pills sit side-by-side on iPhone screens and all 4 basemap layers sit cleanly on one row.
5. **Zoom-aware stop pins & live GPS Nearest-Stop Radar** — Dots when zoomed out, numbered pins when zoomed in (or toggle **Always Show**), plus tap any stop for Street View, BusTimes live departures, Learn toggle & personal cue notes.
6. **X51 toggle** — Switch cleanly between **B'ham ↔ Walsall** (13 limited-stop stops) and **Full to Cannock**.

## How to Deploy
1. Unzip `walsall-city-route-trainer-v5-pwa.zip`.
2. Drag the unzipped folder onto **Netlify Drop** (`https://app.netlify.com/drop`), or upload to **Cloudflare Pages** / **GitHub Pages** so it is served over **HTTPS**.
3. Open your HTTPS link in **Safari** on your iPhone (on Wi-Fi/4G) and wait ~3 seconds until the sync pill turns green (`OSM Exact Roads`).
4. Tap **Share → Add to Home Screen**.
