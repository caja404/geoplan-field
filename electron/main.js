const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const { randomUUID: uuidv4 } = require("crypto");

let mainWindow;
let db;

// ---------------------------------------------------------------------------
// Database setup (SQLite via better-sqlite3) — lives in userData so it
// survives app updates and works fully offline.
// ---------------------------------------------------------------------------
function initDatabase() {
  const Database = require("better-sqlite3");
  const dbDir = app.getPath("userData");
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

  db = new Database(path.join(dbDir, "geoplan-field.db"));
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS features (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      category      TEXT DEFAULT 'general',
      notes         TEXT DEFAULT '',
      geometry_type TEXT NOT NULL,          -- Point | LineString | Polygon
      geojson       TEXT NOT NULL,          -- Full GeoJSON Feature as string
      photo_path    TEXT,                   -- Local copy of attached photo
      photo_meta    TEXT,                   -- JSON: EXIF summary
      source        TEXT DEFAULT 'manual',  -- manual | gps | photo-exif
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      synced        INTEGER DEFAULT 0       -- 0 = pending, 1 = synced (future)
    );
    CREATE INDEX IF NOT EXISTS idx_features_category ON features(category);
    CREATE INDEX IF NOT EXISTS idx_features_synced ON features(synced);
  `);
}

// Directory where imported photos are copied so records never break if the
// original file (USB stick, camera SD card) is removed.
function photosDir() {
  const dir = path.join(app.getPath("userData"), "photos");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    backgroundColor: "#10141a",
    title: "Geoplan Field",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  mainWindow.setMenuBarVisibility(false);
}

// Grant geolocation permission requests from the renderer (Windows Location
// Services must also be enabled in Settings on the tablet).
app.whenReady().then(() => {
  initDatabase();

  const ses = require("electron").session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === "geolocation" || permission === "media");
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// ---------------------------------------------------------------------------
// IPC: Features CRUD
// ---------------------------------------------------------------------------
ipcMain.handle("features:save", (event, feature) => {
  const now = new Date().toISOString();
  const id = feature.id || uuidv4();

  const stmt = db.prepare(`
    INSERT INTO features
      (id, name, category, notes, geometry_type, geojson, photo_path, photo_meta, source, created_at, updated_at, synced)
    VALUES
      (@id, @name, @category, @notes, @geometry_type, @geojson, @photo_path, @photo_meta, @source, @created_at, @updated_at, 0)
    ON CONFLICT(id) DO UPDATE SET
      name = @name,
      category = @category,
      notes = @notes,
      geometry_type = @geometry_type,
      geojson = @geojson,
      photo_path = @photo_path,
      photo_meta = @photo_meta,
      updated_at = @updated_at,
      synced = 0
  `);

  stmt.run({
    id,
    name: feature.name || "Untitled",
    category: feature.category || "general",
    notes: feature.notes || "",
    geometry_type: feature.geometry_type,
    geojson: JSON.stringify(feature.geojson),
    photo_path: feature.photo_path || null,
    photo_meta: feature.photo_meta ? JSON.stringify(feature.photo_meta) : null,
    source: feature.source || "manual",
    created_at: feature.created_at || now,
    updated_at: now,
  });

  return { ok: true, id };
});

ipcMain.handle("features:list", () => {
  const rows = db.prepare("SELECT * FROM features ORDER BY created_at DESC").all();
  return rows.map((r) => ({
    ...r,
    geojson: JSON.parse(r.geojson),
    photo_meta: r.photo_meta ? JSON.parse(r.photo_meta) : null,
  }));
});

ipcMain.handle("features:delete", (event, id) => {
  const row = db.prepare("SELECT photo_path FROM features WHERE id = ?").get(id);
  if (row && row.photo_path && fs.existsSync(row.photo_path)) {
    try { fs.unlinkSync(row.photo_path); } catch (_) { /* non-fatal */ }
  }
  db.prepare("DELETE FROM features WHERE id = ?").run(id);
  return { ok: true };
});

ipcMain.handle("features:stats", () => {
  const total = db.prepare("SELECT COUNT(*) AS c FROM features").get().c;
  const pending = db.prepare("SELECT COUNT(*) AS c FROM features WHERE synced = 0").get().c;
  const byType = db
    .prepare("SELECT geometry_type, COUNT(*) AS c FROM features GROUP BY geometry_type")
    .all();
  return { total, pending, byType };
});

// ---------------------------------------------------------------------------
// IPC: Photo import with EXIF GPS extraction
// ---------------------------------------------------------------------------
ipcMain.handle("photo:import", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Import geotagged photo",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "heic", "tiff", "webp"] }],
  });

  if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true };

  const exifr = require("exifr");
  const imported = [];
  const failed = [];

  for (const srcPath of result.filePaths) {
    try {
      const exif = await exifr.parse(srcPath, {
        gps: true,
        pick: [
          "latitude", "longitude",
          "GPSLatitude", "GPSLatitudeRef", "GPSLongitude", "GPSLongitudeRef",
          "GPSAltitude", "DateTimeOriginal", "Make", "Model",
          "GPSImgDirection", "GPSHPositioningError",
        ],
      });

      if (!exif || exif.latitude == null || exif.longitude == null) {
        failed.push({ file: path.basename(srcPath), reason: "No GPS data in EXIF" });
        continue;
      }

      // Copy photo into app storage so record stays valid offline
      const ext = path.extname(srcPath);
      const destName = `${uuidv4()}${ext}`;
      const destPath = path.join(photosDir(), destName);
      fs.copyFileSync(srcPath, destPath);

      imported.push({
        file: path.basename(srcPath),
        photo_path: destPath,
        lat: exif.latitude,
        lon: exif.longitude,
        meta: {
          altitude: exif.GPSAltitude ?? null,
          taken_at: exif.DateTimeOriginal ? new Date(exif.DateTimeOriginal).toISOString() : null,
          camera: [exif.Make, exif.Model].filter(Boolean).join(" ") || null,
          direction: exif.GPSImgDirection ?? null,
          accuracy_m: exif.GPSHPositioningError ?? null,
          original_file: path.basename(srcPath),
        },
      });
    } catch (err) {
      failed.push({ file: path.basename(srcPath), reason: err.message });
    }
  }

  return { ok: true, imported, failed };
});

// Save an in-app camera capture (base64 data URL) to app storage and return
// its path, so the record survives offline just like an imported photo.
ipcMain.handle("photo:save", (event, dataUrl) => {
  try {
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(dataUrl || "");
    if (!m) return { ok: false, reason: "Invalid image data" };
    const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
    const buf = Buffer.from(m[2], "base64");
    const destName = `${uuidv4()}.${ext}`;
    const destPath = path.join(photosDir(), destName);
    fs.writeFileSync(destPath, buf);
    return { ok: true, photo_path: destPath };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

// Serve a local photo to the renderer as a data URL (avoids file:// CSP issues)
ipcMain.handle("photo:read", (event, photoPath) => {
  try {
    if (!photoPath || !fs.existsSync(photoPath)) return null;
    const buf = fs.readFileSync(photoPath);
    const ext = path.extname(photoPath).slice(1).toLowerCase();
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
});

// ---------------------------------------------------------------------------
// IPC: Export — GeoJSON (QGIS / Manifold ready) and CSV
// ---------------------------------------------------------------------------
ipcMain.handle("export:geojson", async () => {
  const rows = db.prepare("SELECT * FROM features ORDER BY created_at ASC").all();
  if (rows.length === 0) return { ok: false, reason: "No features to export" };

  const fc = {
    type: "FeatureCollection",
    features: rows.map((r) => {
      const f = JSON.parse(r.geojson);
      f.properties = {
        ...(f.properties || {}),
        id: r.id,
        name: r.name,
        category: r.category,
        notes: r.notes,
        source: r.source,
        photo: r.photo_path ? path.basename(r.photo_path) : null,
        photo_meta: r.photo_meta ? JSON.parse(r.photo_meta) : null,
        created_at: r.created_at,
      };
      return f;
    }),
  };

  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Export GeoJSON",
    defaultPath: `geoplan-field-${new Date().toISOString().slice(0, 10)}.geojson`,
    filters: [{ name: "GeoJSON", extensions: ["geojson", "json"] }],
  });

  if (result.canceled) return { ok: false, canceled: true };
  fs.writeFileSync(result.filePath, JSON.stringify(fc, null, 2));
  return { ok: true, path: result.filePath, count: rows.length };
});

ipcMain.handle("export:csv", async () => {
  const rows = db.prepare("SELECT * FROM features ORDER BY created_at ASC").all();
  if (rows.length === 0) return { ok: false, reason: "No features to export" };

  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = ["id,name,category,geometry_type,lat,lon,notes,source,created_at"];

  for (const r of rows) {
    const g = JSON.parse(r.geojson);
    let lat = "", lon = "";
    if (g.geometry.type === "Point") {
      [lon, lat] = g.geometry.coordinates;
    } else {
      // centroid-ish first vertex for reference
      const first = g.geometry.type === "Polygon"
        ? g.geometry.coordinates[0][0]
        : g.geometry.coordinates[0];
      [lon, lat] = first;
    }
    lines.push(
      [r.id, esc(r.name), r.category, r.geometry_type, lat, lon, esc(r.notes), r.source, r.created_at].join(",")
    );
  }

  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Export CSV",
    defaultPath: `geoplan-field-${new Date().toISOString().slice(0, 10)}.csv`,
    filters: [{ name: "CSV", extensions: ["csv"] }],
  });

  if (result.canceled) return { ok: false, canceled: true };
  fs.writeFileSync(result.filePath, lines.join("\n"));
  return { ok: true, path: result.filePath, count: rows.length };
});

ipcMain.handle("shell:showItem", (event, p) => {
  shell.showItemInFolder(p);
});
