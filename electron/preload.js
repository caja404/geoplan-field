const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // Features
  saveFeature: (feature) => ipcRenderer.invoke("features:save", feature),
  listFeatures: () => ipcRenderer.invoke("features:list"),
  deleteFeature: (id) => ipcRenderer.invoke("features:delete", id),
  stats: () => ipcRenderer.invoke("features:stats"),

  // Photos
  importPhotos: () => ipcRenderer.invoke("photo:import"),
  savePhoto: (dataUrl) => ipcRenderer.invoke("photo:save", dataUrl),
  readPhoto: (photoPath) => ipcRenderer.invoke("photo:read", photoPath),

  // Export
  exportGeoJSON: () => ipcRenderer.invoke("export:geojson"),
  exportCSV: () => ipcRenderer.invoke("export:csv"),
  showItemInFolder: (p) => ipcRenderer.invoke("shell:showItem", p),
});
