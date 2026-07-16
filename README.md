`# Geoplan Field

**Offline-first field geotagging and spatial data collection** — built for the Getac F110 G6 rugged tablet (Windows 11), runs on any Windows PC.

Electron + SQLite + Leaflet. No server, no API, fully local.

---

## Features

| Feature | Details |
|---|---|
| 📍 GPS Point Capture | One tap → captures device GPS with accuracy reading |
| ● Manual Point | Tap map to drop a point |
| ╱ Path / Line | Multi-vertex line drawing with live distance (m / km) |
| ⬠ Area / Polygon | Polygon drawing with computed area (sqm / hectares) |
| ▣ Photo Import | Import geotagged photos — reads **EXIF GPS**, altitude, camera, timestamp; auto-plots on map |
| 💾 Local SQLite | All records stored offline in local database |
| ⇩ GeoJSON Export | One click → `.geojson` ready for **QGIS / Manifold / ArcGIS** |
| ⇩ CSV Export | Flat table export for spreadsheets |
| 🔄 Sync-ready | Records flagged `pending` — sync backend can be added later |

---

## Quick Start (Development)

```bash
# 1. Clone / copy the project folder
cd geoplan-field

# 2. Install dependencies
npm install

# 3. Run the app
npm start
```

> **Note:** `better-sqlite3` compiles a native module. `npm install` handles this automatically via `electron-builder install-app-deps` (postinstall). If it fails on Windows, install build tools once:
> ```bash
> npm install --global windows-build-tools
> ```
> or install "Desktop development with C++" via Visual Studio Build Tools.

---

## Building the .exe

### Option A — Local build (on your Windows laptop)

```bash
npm run build:win
```

Output lands in `dist/`:
- `Geoplan Field Setup 0.1.0.exe` — NSIS installer
- `Geoplan Field 0.1.0.exe` — portable, single-file (great for USB deployment to the Getac)

### Option B — GitHub Actions (automated, no local build needed)

The included workflow (`.github/workflows/build.yml`) builds the exe in the cloud.

1. Push this repo to GitHub
2. **Manual build:** Go to **Actions** tab → **Build Windows EXE** → **Run workflow**
3. **Tagged release build:**
   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```
   → Auto-builds AND creates a GitHub Release with the .exe attached

Download the artifact from the workflow run page (kept for 30 days) or from Releases.

---

## Deploying to the Getac F110 G6

1. Copy the **portable .exe** to the tablet (USB / network share)
2. Run it — no install needed for portable build
3. Enable **Windows Location Services**:
   `Settings → Privacy & security → Location → ON`
4. GPS readout appears in the bottom-left toolbar once a fix is acquired
5. All data saves to:
   `C:\Users\<user>\AppData\Roaming\geoplan-field\`
   - `geoplan-field.db` — SQLite database
   - `photos\` — imported photo copies

---

## Field Workflow

```
1. CAPTURE
   ◎ GPS POINT — stand at the asset, tap, save with name/category/notes
   ● POINT     — tap map manually
   ╱ PATH      — walk a route or trace a road (shows distance)
   ⬠ AREA      — trace a lot boundary (shows hectares)
   ▣ PHOTOS    — import photos from camera/phone; GPS auto-extracted

2. REVIEW
   Right panel lists all records — filter by category, zoom to any
   feature, view photo thumbnails

3. EXPORT
   ⇩ GEOJSON → open directly in QGIS or Manifold
   ⇩ CSV     → flat table with coordinates
```

### Categories
General · Infrastructure · Boundary · Survey Point · Utility · Photo

---

## Offline Behavior

- **Records**: 100% offline — SQLite lives on the device
- **Photos**: copied into app storage; originals can be removed
- **Map tiles**: OpenStreetMap tiles need internet the *first* time an area is viewed; previously viewed tiles remain in Electron's HTTP cache. For fully offline basemaps, add an MBTiles layer later (noted in Roadmap).
- **Sync**: every record is flagged `PENDING` — when you add a backend later, the sync queue logic slots into `synced` column

---

## Project Structure

```
geoplan-field/
├── package.json                 # deps + electron-builder config
├── electron/
│   ├── main.js                  # window, SQLite, EXIF parsing, IPC, exports
│   └── preload.js               # secure bridge (contextIsolation)
├── renderer/
│   ├── index.html               # UI shell
│   ├── styles.css               # industrial field-tool theme
│   └── app.js                   # map, drawing, GPS, records logic
└── .github/workflows/
    └── build.yml                # Windows .exe CI build
```

---

## Tech Notes

- **GPS**: uses `navigator.geolocation` → Windows Location API → Getac's built-in GNSS receiver. Accuracy shown live (±m).
- **EXIF**: `exifr` extracts latitude/longitude, altitude, direction, timestamp, camera model, and positioning error where available.
- **Geometry math**: haversine distance for paths, spherical excess for polygon area — accurate at field scales.
- **Security**: `contextIsolation: true`, no `nodeIntegration`; renderer talks to main only through the preload bridge.

---

## Roadmap (post-prototype)

- [ ] Offline basemap via MBTiles / local tile server
- [ ] Edit existing geometries (drag vertices)
- [ ] Sync backend (FastAPI + PostGIS) using the existing `synced` flag
- [ ] Shapefile export
- [ ] Attach photos to any feature (not just EXIF imports)
- [ ] Multi-project / job-site separation

---

## License

MIT — Geoplan Philippines internal prototype.
