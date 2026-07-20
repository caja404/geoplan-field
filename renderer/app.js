/* =========================================================
   GEOPLAN FIELD — renderer logic
   Map + drawing (point / path / polygon), GPS capture,
   geotagged photo import, local records, GeoJSON export.
   ========================================================= */

// ---------------------------------------------------------
// Map setup
// ---------------------------------------------------------
const map = L.map("map", { zoomControl: true }).setView([12.8797, 121.774], 6); // Philippines

// OSM tiles — requires internet the first time; tiles cache in Electron's
// HTTP cache so previously viewed areas keep working offline.
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "© OpenStreetMap contributors",
}).addTo(map);

const featureLayer = L.featureGroup().addTo(map);
const layerById = new Map(); // record id -> leaflet layer

// ---------------------------------------------------------
// State
// ---------------------------------------------------------
let activeDraw = null;        // current L.Draw handler
let pendingGeometry = null;   // geometry waiting to be saved via modal
let pendingSource = "manual";
let pendingPhoto = null;      // photo info when saving photo-derived point
let editingId = null;         // record id being edited
let gpsWatchId = null;
let lastGpsFix = null;        // latest coords from the GPS watch (camera fallback)

// Camera capture state
let cameraStream = null;
let capturedRawDataUrl = null;    // unstamped frame; stamp is composited on save
let videoDevices = [];            // enumerated video input devices
let currentDeviceIndex = 0;       // index into videoDevices for the active camera
const CAMERA_PREF_KEY = "geoplan.cameraDeviceId";

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------
// Connection indicator (for future sync; informational now)
// ---------------------------------------------------------
function updateConn() {
  const el = $("conn-indicator");
  if (navigator.onLine) {
    el.classList.add("online");
    $("conn-text").textContent = "ONLINE";
  } else {
    el.classList.remove("online");
    $("conn-text").textContent = "OFFLINE";
  }
}
window.addEventListener("online", updateConn);
window.addEventListener("offline", updateConn);
updateConn();

// ---------------------------------------------------------
// Toast
// ---------------------------------------------------------
let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
}

// ---------------------------------------------------------
// GPS — live readout + capture point
// ---------------------------------------------------------
function startGpsWatch() {
  if (!("geolocation" in navigator)) return;
  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      lastGpsFix = pos.coords;
      $("gps-lat").textContent = pos.coords.latitude.toFixed(6);
      $("gps-lon").textContent = pos.coords.longitude.toFixed(6);
      $("gps-acc").textContent = `±${Math.round(pos.coords.accuracy)}m`;
      updateCameraBadge();
    },
    () => {
      $("gps-lat").textContent = "N/A";
      $("gps-lon").textContent = "N/A";
      $("gps-acc").textContent = "N/A";
    },
    { enableHighAccuracy: true, maximumAge: 3000 }
  );
}
startGpsWatch();

$("tool-gps").addEventListener("click", () => {
  if (!("geolocation" in navigator)) {
    toast("GEOLOCATION NOT AVAILABLE ON THIS DEVICE");
    return;
  }
  toast("ACQUIRING GPS FIX...");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude, accuracy, altitude } = pos.coords;
      map.setView([latitude, longitude], 18);
      pendingGeometry = {
        type: "Feature",
        properties: { gps_accuracy_m: Math.round(accuracy), altitude: altitude ?? null },
        geometry: { type: "Point", coordinates: [longitude, latitude] },
      };
      pendingSource = "gps";
      pendingPhoto = null;
      openSaveModal(
        "SAVE GPS POINT",
        `POINT ${latitude.toFixed(6)}, ${longitude.toFixed(6)} (±${Math.round(accuracy)}m)`
      );
    },
    (err) => toast(`GPS ERROR: ${err.message.toUpperCase()}`),
    { enableHighAccuracy: true, timeout: 15000 }
  );
});

// ---------------------------------------------------------
// Drawing tools (Leaflet.draw handlers used directly)
// ---------------------------------------------------------
const drawStyles = {
  point: {},
  line: { shapeOptions: { color: "#4da3ff", weight: 4 } },
  polygon: { shapeOptions: { color: "#ffb020", weight: 3, fillOpacity: 0.15 }, allowIntersection: false },
};

function cancelDraw() {
  if (activeDraw) { activeDraw.disable(); activeDraw = null; }
  document.querySelectorAll(".tool").forEach((b) => b.classList.remove("active"));
  $("draw-hint").classList.add("hidden");
}

function startDraw(kind, btn, hint) {
  cancelDraw();
  btn.classList.add("active");
  $("draw-hint-text").textContent = hint;
  $("draw-hint").classList.remove("hidden");

  if (kind === "point") activeDraw = new L.Draw.Marker(map, drawStyles.point);
  if (kind === "line") activeDraw = new L.Draw.Polyline(map, drawStyles.line);
  if (kind === "polygon") activeDraw = new L.Draw.Polygon(map, drawStyles.polygon);
  activeDraw.enable();
}

$("tool-point").addEventListener("click", () =>
  startDraw("point", $("tool-point"), "TAP MAP TO PLACE POINT")
);
$("tool-line").addEventListener("click", () =>
  startDraw("line", $("tool-line"), "TAP TO ADD VERTICES · TAP LAST POINT TO FINISH")
);
$("tool-polygon").addEventListener("click", () =>
  startDraw("polygon", $("tool-polygon"), "TAP TO ADD VERTICES · TAP FIRST POINT TO CLOSE AREA")
);
$("draw-cancel").addEventListener("click", cancelDraw);

map.on(L.Draw.Event.CREATED, (e) => {
  cancelDraw();
  const gj = e.layer.toGeoJSON();
  pendingGeometry = gj;
  pendingSource = "manual";
  pendingPhoto = null;

  const t = gj.geometry.type;
  let summary = "";
  if (t === "Point") {
    const [lon, lat] = gj.geometry.coordinates;
    summary = `POINT ${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  } else if (t === "LineString") {
    const meters = lineLengthMeters(gj.geometry.coordinates);
    summary = `PATH · ${gj.geometry.coordinates.length} VERTICES · ${formatDistance(meters)}`;
  } else if (t === "Polygon") {
    const ring = gj.geometry.coordinates[0];
    const area = polygonAreaSqMeters(ring);
    summary = `AREA · ${ring.length - 1} VERTICES · ${formatArea(area)}`;
  }
  openSaveModal(`SAVE ${t.toUpperCase()}`, summary);
});

// ---------------------------------------------------------
// Geometry math (simple spherical approximations)
// ---------------------------------------------------------
const R = 6371000;
function haversine([lon1, lat1], [lon2, lat2]) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function lineLengthMeters(coords) {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += haversine(coords[i - 1], coords[i]);
  return m;
}
function polygonAreaSqMeters(ring) {
  // Spherical excess approximation (fine for field-scale polygons)
  const toRad = (d) => (d * Math.PI) / 180;
  let area = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[i + 1];
    area += toRad(lon2 - lon1) * (2 + Math.sin(toRad(lat1)) + Math.sin(toRad(lat2)));
  }
  return Math.abs((area * R * R) / 2);
}
function formatDistance(m) {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} KM` : `${Math.round(m)} M`;
}
function formatArea(sq) {
  if (sq >= 10000) return `${(sq / 10000).toFixed(2)} HA`;
  return `${Math.round(sq)} SQM`;
}

// ---------------------------------------------------------
// Save modal
// ---------------------------------------------------------
function openSaveModal(title, geomSummary, existing = null) {
  $("modal-title").textContent = title;
  $("f-geom-summary").textContent = geomSummary;
  $("f-name").value = existing?.name || "";
  $("f-category").value = existing?.category || (pendingSource === "photo-exif" ? "photo" : "general");
  $("f-notes").value = existing?.notes || "";
  $("modal-backdrop").classList.remove("hidden");
  $("f-name").focus();
}
function closeSaveModal() {
  $("modal-backdrop").classList.add("hidden");
  pendingGeometry = null;
  pendingPhoto = null;
  editingId = null;
}
$("modal-cancel").addEventListener("click", closeSaveModal);

$("modal-save").addEventListener("click", async () => {
  if (!pendingGeometry) return closeSaveModal();

  const record = {
    id: editingId || undefined,
    name: $("f-name").value.trim() || "Untitled",
    category: $("f-category").value,
    notes: $("f-notes").value.trim(),
    geometry_type: pendingGeometry.geometry.type,
    geojson: pendingGeometry,
    source: pendingSource,
    photo_path: pendingPhoto?.photo_path || null,
    photo_meta: pendingPhoto?.meta || null,
  };

  const res = await window.api.saveFeature(record);
  if (res.ok) {
    toast("RECORD SAVED · PENDING SYNC");
    closeSaveModal();
    await refresh();
  }
});

// ---------------------------------------------------------
// Photo import (EXIF GPS)
// ---------------------------------------------------------
$("tool-photo").addEventListener("click", async () => {
  const res = await window.api.importPhotos();
  if (!res.ok) return;

  // Auto-save each geotagged photo as a Point record
  for (const p of res.imported) {
    const feature = {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [p.lon, p.lat] },
    };
    await window.api.saveFeature({
      name: p.meta.original_file,
      category: "photo",
      notes: p.meta.camera ? `Camera: ${p.meta.camera}` : "",
      geometry_type: "Point",
      geojson: feature,
      source: "photo-exif",
      photo_path: p.photo_path,
      photo_meta: p.meta,
    });
  }

  // Result summary modal
  const wrap = $("photo-import-results");
  wrap.innerHTML = "";
  for (const p of res.imported) {
    wrap.innerHTML += `<div class="import-row ok"><span>${p.file}</span><span>${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</span></div>`;
  }
  for (const f of res.failed) {
    wrap.innerHTML += `<div class="import-row fail"><span>${f.file}</span><span>${f.reason}</span></div>`;
  }
  if (res.imported.length === 0 && res.failed.length === 0) {
    wrap.innerHTML = `<div class="import-row fail"><span>No files selected</span></div>`;
  }
  $("photo-modal-backdrop").classList.remove("hidden");

  if (res.imported.length > 0) await refresh();
});
$("photo-modal-close").addEventListener("click", () =>
  $("photo-modal-backdrop").classList.add("hidden")
);

// ---------------------------------------------------------
// In-app camera capture (built-in tablet camera + live GPS)
// ---------------------------------------------------------
function getCurrentPositionAsync(opts) {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) return reject(new Error("No geolocation"));
    navigator.geolocation.getCurrentPosition(resolve, reject, opts);
  });
}

function updateCameraBadge() {
  const badge = $("camera-gps-badge");
  if (!badge) return;
  if (lastGpsFix) {
    badge.textContent =
      `GPS ${lastGpsFix.latitude.toFixed(6)}, ${lastGpsFix.longitude.toFixed(6)} ` +
      `(±${Math.round(lastGpsFix.accuracy)}m)`;
  } else {
    badge.textContent = "GPS — (waiting for fix)";
  }
}

function setCameraMode(mode /* "live" | "preview" */) {
  const live = mode === "live";
  $("camera-video").classList.toggle("hidden", !live);
  $("camera-preview").classList.toggle("hidden", live);
  $("camera-shutter").classList.toggle("hidden", !live);
  $("camera-switch").classList.toggle("hidden", !live);
  $("camera-retake").classList.toggle("hidden", live);
  $("camera-save").classList.toggle("hidden", live);
}

function looksRear(label) {
  return /back|rear|world|environment/i.test(label || "");
}

async function refreshVideoDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    videoDevices = devices.filter((d) => d.kind === "videoinput");
  } catch {
    videoDevices = [];
  }
}

function activeDeviceId() {
  const track = cameraStream && cameraStream.getVideoTracks()[0];
  return track ? track.getSettings().deviceId : null;
}

// On Windows the `facingMode` hint is ignored, so we select cameras by their
// concrete deviceId. Pass one to open a specific camera; omit for the default.
async function startCameraStream(deviceId) {
  stopCameraStream();
  try {
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = { ideal: "environment" };
    cameraStream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    $("camera-video").srcObject = cameraStream;
  } catch (err) {
    toast(`CAMERA ERROR: ${String(err.message || err).toUpperCase()}`);
  }
}

function stopCameraStream() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
}

async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("NO CAMERA AVAILABLE ON THIS DEVICE");
    return;
  }
  capturedRawDataUrl = null;
  updateCameraBadge();
  setCameraMode("live");
  $("camera-modal-backdrop").classList.remove("hidden");

  // First open grants camera permission; only then are device labels readable.
  await startCameraStream();
  await refreshVideoDevices();

  // Prefer the rear camera: remembered choice → a rear-labelled device →
  // last enumerated camera (front is usually first on Windows tablets).
  let targetId = null;
  const saved = localStorage.getItem(CAMERA_PREF_KEY);
  if (saved && videoDevices.some((d) => d.deviceId === saved)) {
    targetId = saved;
  } else {
    const rear = videoDevices.find((d) => looksRear(d.label));
    if (rear) targetId = rear.deviceId;
    else if (videoDevices.length > 1) targetId = videoDevices[videoDevices.length - 1].deviceId;
  }

  if (targetId && targetId !== activeDeviceId()) await startCameraStream(targetId);
  currentDeviceIndex = Math.max(
    0,
    videoDevices.findIndex((d) => d.deviceId === activeDeviceId())
  );
}

function closeCamera() {
  stopCameraStream();
  capturedRawDataUrl = null;
  $("camera-modal-backdrop").classList.add("hidden");
}

function captureFrame() {
  const v = $("camera-video");
  if (!v.videoWidth) {
    toast("CAMERA NOT READY YET");
    return;
  }
  const canvas = $("camera-canvas");
  canvas.width = v.videoWidth;
  canvas.height = v.videoHeight;
  canvas.getContext("2d").drawImage(v, 0, 0, canvas.width, canvas.height);
  capturedRawDataUrl = canvas.toDataURL("image/jpeg", 0.92);

  // Show a preview with a best-effort stamp from the latest live fix.
  const previewLines = lastGpsFix
    ? buildStampLines(lastGpsFix, new Date())
    : ["LOCATING…", formatStampTime(new Date())];
  composeStamped(capturedRawDataUrl, previewLines).then((url) => {
    $("camera-preview").src = url;
  });

  setCameraMode("preview");
  stopCameraStream(); // release camera while reviewing to save power
}

async function retakePhoto() {
  capturedRawDataUrl = null;
  setCameraMode("live");
  const dev = videoDevices[currentDeviceIndex];
  await startCameraStream(dev ? dev.deviceId : undefined);
}

// ----- Stamp compositing (timestamp + coordinates burned into the photo) ----
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function formatStampTime(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function buildStampLines(coords, date) {
  const ns = coords.latitude >= 0 ? "N" : "S";
  const ew = coords.longitude >= 0 ? "E" : "W";
  const coordLine = `${Math.abs(coords.latitude).toFixed(6)}°${ns}  ${Math.abs(coords.longitude).toFixed(6)}°${ew}`;
  const acc = coords.accuracy != null ? `  ±${Math.round(coords.accuracy)}m` : "";
  return [coordLine, formatStampTime(date) + acc];
}

// Subtle bottom-left stamp: a soft gradient scrim for legibility (never a
// solid block), a thin amber accent bar, and two mono lines with a shadow.
function drawStamp(ctx, w, h, lines) {
  const base = Math.min(w, h);
  const fontSize = Math.round(base * 0.030);
  const pad = Math.round(base * 0.028);
  const lineGap = Math.round(fontSize * 0.45);
  ctx.font = `600 ${fontSize}px Consolas, "Cascadia Mono", monospace`;
  ctx.textBaseline = "top";

  const blockH = lines.length * fontSize + (lines.length - 1) * lineGap;
  const scrimH = blockH + pad * 2;
  const grad = ctx.createLinearGradient(0, h - scrimH, 0, h);
  grad.addColorStop(0, "rgba(8,10,14,0)");
  grad.addColorStop(1, "rgba(8,10,14,0.68)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, h - scrimH, w, scrimH);

  const barW = Math.max(3, Math.round(fontSize * 0.14));
  const topY = h - pad - blockH;
  const barX = pad;
  const textX = barX + barW + Math.round(fontSize * 0.5);

  ctx.fillStyle = "#ffb020";
  ctx.fillRect(barX, topY, barW, blockH);

  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = Math.round(fontSize * 0.3);
  lines.forEach((ln, i) => {
    ctx.fillStyle = i === 0 ? "#ffffff" : "rgba(232,237,243,0.92)";
    ctx.fillText(ln, textX, topY + i * (fontSize + lineGap));
  });
  ctx.shadowBlur = 0;
}

async function composeStamped(rawDataUrl, lines) {
  const img = await loadImage(rawDataUrl);
  const canvas = $("camera-canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  if (lines && lines.length) drawStamp(ctx, canvas.width, canvas.height, lines);
  return canvas.toDataURL("image/jpeg", 0.9);
}

async function switchCamera() {
  if (videoDevices.length < 2) await refreshVideoDevices();
  if (videoDevices.length < 2) {
    toast("ONLY ONE CAMERA DETECTED");
    return;
  }
  currentDeviceIndex = (currentDeviceIndex + 1) % videoDevices.length;
  const dev = videoDevices[currentDeviceIndex];
  await startCameraStream(dev.deviceId);
  localStorage.setItem(CAMERA_PREF_KEY, dev.deviceId); // remember the choice
  toast(`CAMERA ${currentDeviceIndex + 1}/${videoDevices.length}${looksRear(dev.label) ? " · REAR" : ""}`);
}

async function saveCameraPhoto() {
  if (!capturedRawDataUrl) return;

  toast("ACQUIRING GPS FIX...");
  let coords = null;
  try {
    const pos = await getCurrentPositionAsync({ enableHighAccuracy: true, timeout: 12000 });
    coords = pos.coords;
  } catch {
    coords = lastGpsFix; // fall back to the latest watched fix
  }

  if (!coords || coords.latitude == null || coords.longitude == null) {
    toast("NO GPS FIX — CANNOT GEOTAG PHOTO");
    return; // keep the preview so the user can retry
  }

  // Burn the authoritative coordinates + timestamp into the saved image.
  const takenAtDate = new Date();
  const stampedDataUrl = await composeStamped(
    capturedRawDataUrl,
    buildStampLines(coords, takenAtDate)
  );

  const saveRes = await window.api.savePhoto(stampedDataUrl);
  if (!saveRes.ok) {
    toast(`PHOTO SAVE FAILED: ${String(saveRes.reason || "").toUpperCase()}`);
    return;
  }

  const lat = coords.latitude;
  const lon = coords.longitude;
  const takenAt = takenAtDate.toISOString();
  const feature = {
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: [lon, lat] },
  };

  await window.api.saveFeature({
    name: `Photo ${takenAt.slice(0, 19).replace("T", " ")}`,
    category: "photo",
    notes: "",
    geometry_type: "Point",
    geojson: feature,
    source: "photo-camera",
    photo_path: saveRes.photo_path,
    photo_meta: {
      altitude: coords.altitude ?? null,
      taken_at: takenAt,
      accuracy_m: coords.accuracy != null ? Math.round(coords.accuracy) : null,
      heading: coords.heading ?? null,
      camera: "Device camera",
      source: "camera",
    },
  });

  toast("PHOTO SAVED · PENDING SYNC");
  closeCamera();
  await refresh();
}

$("tool-camera").addEventListener("click", openCamera);
$("camera-cancel").addEventListener("click", closeCamera);
$("camera-shutter").addEventListener("click", captureFrame);
$("camera-retake").addEventListener("click", retakePhoto);
$("camera-save").addEventListener("click", saveCameraPhoto);
$("camera-switch").addEventListener("click", switchCamera);

// ---------------------------------------------------------
// Export
// ---------------------------------------------------------
$("tool-export").addEventListener("click", async () => {
  const res = await window.api.exportGeoJSON();
  if (res.ok) {
    toast(`EXPORTED ${res.count} FEATURES → GEOJSON`);
    window.api.showItemInFolder(res.path);
  } else if (res.reason) toast(res.reason.toUpperCase());
});

$("tool-csv").addEventListener("click", async () => {
  const res = await window.api.exportCSV();
  if (res.ok) {
    toast(`EXPORTED ${res.count} RECORDS → CSV`);
    window.api.showItemInFolder(res.path);
  } else if (res.reason) toast(res.reason.toUpperCase());
});

// ---------------------------------------------------------
// Records list + map rendering
// ---------------------------------------------------------
const geomStyles = {
  Point: { radius: 7, color: "#35d07f", fillColor: "#35d07f", fillOpacity: 0.9, weight: 2 },
  photoPoint: { radius: 7, color: "#ffb020", fillColor: "#ffb020", fillOpacity: 0.9, weight: 2 },
  LineString: { color: "#4da3ff", weight: 4 },
  Polygon: { color: "#ffb020", weight: 3, fillOpacity: 0.15 },
};

function renderMap(records) {
  featureLayer.clearLayers();
  layerById.clear();

  for (const r of records) {
    const layer = L.geoJSON(r.geojson, {
      style: () => geomStyles[r.geometry_type] || {},
      pointToLayer: (feat, latlng) =>
        L.circleMarker(
          latlng,
          r.source === "photo-exif" || r.source === "photo-camera"
            ? geomStyles.photoPoint
            : geomStyles.Point
        ),
    });

    layer.bindPopup(
      `<b>${escapeHtml(r.name)}</b><br>` +
      `<span style="font-family:monospace;font-size:11px">${r.category.toUpperCase()} · ${r.geometry_type}</span>` +
      (r.notes ? `<br>${escapeHtml(r.notes)}` : "")
    );

    layer.addTo(featureLayer);
    layerById.set(r.id, layer);
  }
}

async function renderList(records) {
  const list = $("records-list");
  const filter = $("filter-category").value;
  const shown = filter ? records.filter((r) => r.category === filter) : records;

  if (shown.length === 0) {
    list.innerHTML = `<div class="empty-state">NO RECORDS YET<br>CAPTURE GPS · DRAW · IMPORT PHOTOS</div>`;
    return;
  }

  list.innerHTML = "";
  for (const r of shown) {
    const div = document.createElement("div");
    div.className = `record type-${r.geometry_type}`;

    const created = new Date(r.created_at);
    div.innerHTML = `
      <div class="record-top">
        <span class="record-name">${escapeHtml(r.name)}</span>
        <span class="record-type">${r.geometry_type === "LineString" ? "PATH" : r.geometry_type.toUpperCase()}</span>
      </div>
      <div class="record-meta">
        <span>${r.category.toUpperCase()} · ${created.toLocaleDateString()} ${created.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
        <span class="record-sync">${r.synced ? "SYNCED" : "PENDING"}</span>
      </div>
      <div class="record-actions">
        <button class="btn-zoom">ZOOM</button>
        <button class="btn-delete">DELETE</button>
      </div>
    `;

    // Photo thumbnail
    if (r.photo_path) {
      const img = document.createElement("img");
      img.className = "record-photo-thumb";
      window.api.readPhoto(r.photo_path).then((dataUrl) => {
        if (dataUrl) img.src = dataUrl;
      });
      div.insertBefore(img, div.querySelector(".record-actions"));
    }

    div.querySelector(".btn-zoom").addEventListener("click", (e) => {
      e.stopPropagation();
      const layer = layerById.get(r.id);
      if (!layer) return;
      if (r.geometry_type === "Point") {
        const [lon, lat] = r.geojson.geometry.coordinates;
        map.setView([lat, lon], 18);
      } else {
        map.fitBounds(layer.getBounds(), { padding: [40, 40] });
      }
      layer.eachLayer((l) => l.openPopup && l.openPopup());
    });

    div.querySelector(".btn-delete").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${r.name}"?`)) return;
      await window.api.deleteFeature(r.id);
      toast("RECORD DELETED");
      await refresh();
    });

    list.appendChild(div);
  }
}

$("filter-category").addEventListener("change", refresh);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// ---------------------------------------------------------
// Refresh cycle
// ---------------------------------------------------------
async function refresh() {
  const records = await window.api.listFeatures();
  renderMap(records);
  await renderList(records);

  const stats = await window.api.stats();
  $("stat-total").textContent = stats.total;
  $("stat-pending").textContent = stats.pending;
}

refresh();
