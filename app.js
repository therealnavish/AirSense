/* =========================================================
   AirSense V3 — app.js (PART 1: Live Data, Alerts & Charts)
   ========================================================= */

const GAS_API_URL =
  "https://script.google.com/macros/s/AKfycbzIP3oxPKmgrrcKhmOmmD1z5zZVuVzsCU6g-xEDKTuDSI5HQVvKlFJalr_Cc5Z2yJCA7Q/exec";

// Shared global state (Part 2 in Step 3 will plug directly into this)
window.AirSenseState = {
  apiUrl: GAS_API_URL,
  airRows: [],
  soilRows: [],
  config: { intervalSeconds: 60, enabled: true },
  charts: {},
  refreshTimer: null,
  onAirDataHooks: []
};

// -------------------- UTILITIES --------------------
const $ = (id) => document.getElementById(id);

function num(val, fallback = null) {
  if (val === "" || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function fmt(val, digits = 1, fallback = "--") {
  const n = num(val);
  return n === null ? fallback : n.toFixed(digits);
}

// Safely read value from our sensor-specific Google Sheet headers
function getCol(row, ...keys) {
  for (const k of keys) {
    if (row && row[k] !== undefined && row[k] !== "") return row[k];
  }
  return "";
}

function normalizeRow(raw) {
  const tsRaw = getCol(raw, "Server Timestamp", "Timestamp");
  const tsDate = tsRaw ? new Date(tsRaw) : null;
  return {
    raw,
    timestamp: tsDate && !isNaN(tsDate) ? tsDate : null,
    deviceTime: getCol(raw, "Device Time (UTC)"),
    temp: num(getCol(raw, "BME680 - Temperature (C)", "Temperature (C)")),
    hum: num(getCol(raw, "BME680 - Humidity (%)", "Humidity (%)")),
    pres: num(getCol(raw, "BME680 - Pressure (hPa)", "Pressure (hPa)")),
    vocKohm: num(getCol(raw, "BME680 - VOC Gas Resistance (KOhm)", "VOC Gas Resistance (KOhm)", "Gas (KOhm)")),
    vocScore: num(getCol(raw, "BME680 - VOC Air Quality Score (0-100)", "VOC Air Quality Score (0-100)", "Air Quality Score (0-100)")),
    vocQuality: getCol(raw, "BME680 - VOC Quality", "VOC Quality", "Gas Quality"),
    dust: num(getCol(raw, "GP2Y1010 - Dust (ug/m3)", "Dust (ug/m3)", "Dust (mg/m3)")),
    no2V: num(getCol(raw, "SEN0574 - NO2 (V)", "NO2 (V)")),
    no2Change: num(getCol(raw, "SEN0574 - NO2 Change (%)", "NO2 Change (%)")),
    no2ppm: num(getCol(raw, "SEN0574 - NO2 (est. ppm)", "NO2 (est. ppm)")),
    no2Quality: getCol(raw, "SEN0574 - NO2 Quality", "NO2 Quality"),
    coV: num(getCol(raw, "SEN0564 - CO (V)", "CO (V)")),
    coChange: num(getCol(raw, "SEN0564 - CO Change (%)", "CO Change (%)")),
    coppm: num(getCol(raw, "SEN0564 - CO (est. ppm)", "CO (est. ppm)")),
    coQuality: getCol(raw, "SEN0564 - CO Quality", "CO Quality"),
    co2: num(getCol(raw, "SCD4x - CO2 (ppm)", "CO2 (ppm)")),
    co2Quality: getCol(raw, "SCD4x - CO2 Quality", "CO2 Quality"),
    lat: num(getCol(raw, "EC200U GPS - Latitude", "Latitude")),
    lon: num(getCol(raw, "EC200U GPS - Longitude", "Longitude")),
    alt: num(getCol(raw, "EC200U GPS - Altitude (m)", "Altitude (m)")),
    sats: num(getCol(raw, "EC200U GPS - Satellites", "Satellites")),
    fix: getCol(raw, "EC200U GPS - Fix Type", "GPS Fix"),
    mapsLink: getCol(raw, "EC200U GPS - Maps Link", "Maps Link")
  };
}

// -------------------- QUALITY & THRESHOLD HELPERS --------------------
function qualityClass(label) {
  const s = String(label || "").toLowerCase();
  if (s.includes("very poor") || s.includes("alert") || s.includes("hazard")) return "very-poor";
  if (s.includes("poor")) return "poor";
  if (s.includes("moderate") || s.includes("fair")) return "moderate";
  if (s.includes("good") || s.includes("clean")) return "good";
  return "neutral";
}

function getDustQuality(val) {
  if (val === null) return "--";
  if (val <= 60) return "Good";
  if (val <= 100) return "Moderate";
  if (val <= 150) return "Poor";
  return "Very Poor";
}

function getVocQuality(score, rawLabel) {
  if (rawLabel) return rawLabel;
  if (score === null) return "--";
  if (score >= 80) return "Good";
  if (score >= 60) return "Moderate";
  if (score >= 40) return "Poor";
  return "Very Poor";
}

function getCo2Quality(val, rawLabel) {
  if (rawLabel) return rawLabel;
  if (val === null) return "--";
  if (val <= 800) return "Good";
  if (val <= 1000) return "Moderate";
  if (val <= 1500) return "Poor";
  return "Very Poor";
}

function getGasChangeQuality(change, rawLabel) {
  if (rawLabel) return rawLabel;
  if (change === null) return "--";
  const a = Math.abs(change);
  if (a < 5) return "Good";
  if (a <= 15) return "Moderate";
  if (a <= 30) return "Poor";
  return "Very Poor";
}

function setBadge(id, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || "--";
  el.className = "badge " + qualityClass(text);
}

function setThresholdBar(id, percent, quality) {
  const el = $(id);
  if (!el) return;
  const clamped = Math.max(4, Math.min(100, percent));
  el.style.width = clamped + "%";
  const q = qualityClass(quality);
  const colors = {
    good: "#1E8E3E",
    moderate: "#E37400",
    poor: "#D93025",
    "very-poor": "#8C1D18",
    neutral: "#9AA0A6"
  };
  el.style.background = colors[q] || colors.good;
}

function formatTimeShort(dateObj) {
  if (!dateObj) return "--";
  return dateObj.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function timeAgoText(dateObj) {
  if (!dateObj) return "No readings yet";
  const diffSec = Math.max(0, Math.floor((Date.now() - dateObj.getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ${diffMin % 60}m ago`;
  return dateObj.toLocaleDateString();
}

// -------------------- LIVE DATA FETCHING --------------------
async function fetchLiveAirData() {
  const btnRefresh = $("btnRefresh");
  if (btnRefresh) btnRefresh.style.opacity = "0.6";

  const limitSelect = $("analyticsLimit");
  const limit = limitSelect ? Number(limitSelect.value) || 100 : 100;

  try {
    const url = `${GAS_API_URL}?action=read&limit=${limit}&_t=${Date.now()}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rawList = await res.json();

    const rows = Array.isArray(rawList) ? rawList.map(normalizeRow) : [];
    window.AirSenseState.airRows = rows;

    renderLiveDashboard(rows);

    // Notify Part 2 modules (Map, Analytics, CPCB, Raw Table)
    window.AirSenseState.onAirDataHooks.forEach((fn) => {
      try { fn(rows); } catch (err) { console.error("Hook error:", err); }
    });
  } catch (err) {
    console.error("AirSense fetch error:", err);
    updateConnectionStatus(false, "Sync failed — check internet / Apps Script");
  } finally {
    if (btnRefresh) btnRefresh.style.opacity = "1";
  }
}

// -------------------- RENDER OVERVIEW, SENSORS & ALERTS --------------------
function updateConnectionStatus(isOnline, subtitleText) {
  const chip = $("topStatusChip");
  const chipLabel = $("topStatusLabel");
  const dot = $("deviceDot");
  const statusText = $("deviceStatusText");
  const lastSync = $("deviceLastSync");

  if (chip) chip.className = "status-chip " + (isOnline ? "online" : "offline");
  if (chipLabel) chipLabel.textContent = isOnline ? "Online" : "Offline";
  if (dot) dot.className = "status-dot " + (isOnline ? "online" : "offline");
  if (statusText) statusText.textContent = isOnline ? "Device Online" : "Device Offline";
  if (lastSync && subtitleText) lastSync.textContent = subtitleText;
}

function renderLiveDashboard(rows) {
  const countBadge = $("sampleCountBadge");
  if (countBadge) countBadge.textContent = `${rows.length} samples loaded`;

  if (!rows.length) {
    $("heroQualityBadge").textContent = "Sheet ready — waiting for ESP32-S3 data";
    $("lastUpdatedLabel").textContent = "Last synced: No rows in Data sheet yet";
    updateConnectionStatus(false, "Waiting for first upload");
    return;
  }

  const latest = rows[rows.length - 1];

  // Online check: online if latest reading arrived within 3x interval (minimum 3 mins)
  const thresholdSec = Math.max((window.AirSenseState.config.intervalSeconds || 60) * 3, 180);
  const ageSec = latest.timestamp ? (Date.now() - latest.timestamp.getTime()) / 1000 : Infinity;
  const isOnline = ageSec <= thresholdSec;

  updateConnectionStatus(isOnline, `Last packet: ${timeAgoText(latest.timestamp)}`);
  $("lastUpdatedLabel").textContent = latest.timestamp
    ? `Last reading: ${latest.timestamp.toLocaleString()} (${timeAgoText(latest.timestamp)})`
    : "Last reading: --";

  // Derived Qualities
  const vocQ = getVocQuality(latest.vocScore, latest.vocQuality);
  const dustQ = getDustQuality(latest.dust);
  const co2Q = getCo2Quality(latest.co2, latest.co2Quality);
  const no2Q = getGasChangeQuality(latest.no2Change, latest.no2Quality);
  const coQ = getGasChangeQuality(latest.coChange, latest.coQuality);

  // 1. Hero Card
  $("heroScore").textContent = fmt(latest.vocScore, 0);
  $("heroQualityBadge").textContent = `Air Quality: ${vocQ}`;
  $("heroDust").textContent = `${fmt(latest.dust, 1)} µg/m³`;
  $("heroCo2").textContent = `${fmt(latest.co2, 0)} ppm`;
  $("heroTemp").textContent = `${fmt(latest.temp, 1)} °C`;
  $("heroHum").textContent = `${fmt(latest.hum, 1)} %`;

  const gpsAvailable = latest.lat && latest.lon && latest.lat !== 0;
  $("heroLocationText").innerHTML = gpsAvailable
    ? `<span class="material-symbols-outlined">location_on</span> GPS: ${latest.lat.toFixed(5)}, ${latest.lon.toFixed(5)} (${latest.sats ?? 0} sats)`
    : `<span class="material-symbols-outlined">location_off</span> GPS: No satellite fix (Indoor / Searching)`;

  // 2. Overview 8 Sensor Cards
  setBadge("badge-voc", vocQ);
  $("val-voc-score").textContent = fmt(latest.vocScore, 0);
  $("val-voc-kohm").textContent = `Resistance: ${fmt(latest.vocKohm, 2)} KOhm`;

  setBadge("badge-dust", dustQ);
  $("val-dust").innerHTML = `${fmt(latest.dust, 1)} <small>µg/m³</small>`;

  setBadge("badge-co2", co2Q);
  $("val-co2").innerHTML = `${fmt(latest.co2, 0)} <small>ppm</small>`;

  setBadge("badge-no2", no2Q);
  $("val-no2-ppm").innerHTML = `${fmt(latest.no2ppm, 2)} <small>ppm</small>`;
  $("val-no2-sub").textContent = `Change: ${fmt(latest.no2Change, 1)}% · ${fmt(latest.no2V, 3)} V`;

  setBadge("badge-co", coQ);
  $("val-co-ppm").innerHTML = `${fmt(latest.coppm, 2)} <small>ppm</small>`;
  $("val-co-sub").textContent = `Change: ${fmt(latest.coChange, 1)}% · ${fmt(latest.coV, 3)} V`;

  $("val-temp").innerHTML = `${fmt(latest.temp, 1)} <small>°C</small>`;
  $("val-hum").innerHTML = `${fmt(latest.hum, 1)} <small>%</small>`;
  $("val-pres").innerHTML = `${fmt(latest.pres, 1)} <small>hPa</small>`;

  // 3. Sensor Detail Tab
  setBadge("det-voc-badge", vocQ);
  $("det-voc-kohm").textContent = `${fmt(latest.vocKohm, 2)} KOhm`;
  $("det-voc-score").textContent = `${fmt(latest.vocScore, 0)} / 100`;
  $("det-temp").textContent = `${fmt(latest.temp, 1)} °C`;
  $("det-hum").textContent = `${fmt(latest.hum, 1)} %`;
  $("det-pres").textContent = `${fmt(latest.pres, 1)} hPa`;
  setThresholdBar("bar-voc", latest.vocScore ?? 0, vocQ);

  setBadge("det-dust-badge", dustQ);
  $("det-dust").textContent = `${fmt(latest.dust, 1)} µg/m³`;
  setThresholdBar("bar-dust", ((latest.dust ?? 0) / 150) * 100, dustQ);

  setBadge("det-co2-badge", co2Q);
  $("det-co2").textContent = `${fmt(latest.co2, 0)} ppm`;
  setThresholdBar("bar-co2", ((latest.co2 ?? 400) / 2000) * 100, co2Q);

  const worstGas = [no2Q, coQ].some((q) => qualityClass(q).includes("poor")) ? "Alert" : "Normal";
  setBadge("det-gas-badge", worstGas === "Alert" ? "Poor" : "Good");
  $("det-no2-v").textContent = `${fmt(latest.no2V, 3)} V (${fmt(latest.no2Change, 1)}%)`;
  $("det-no2-ppm").textContent = `${fmt(latest.no2ppm, 2)} ppm`;
  $("det-co-v").textContent = `${fmt(latest.coV, 3)} V (${fmt(latest.coChange, 1)}%)`;
  $("det-co-ppm").textContent = `${fmt(latest.coppm, 2)} ppm`;

  // 4. Global Red Alert Banner
  const alerts = [];
  if (latest.dust !== null && latest.dust > 100) alerts.push(`Dust high (${latest.dust.toFixed(1)} µg/m³)`);
  if (latest.co2 !== null && latest.co2 > 1000) alerts.push(`CO₂ high (${latest.co2.toFixed(0)} ppm)`);
  if (latest.vocScore !== null && latest.vocScore < 60) alerts.push(`VOC quality degraded (Score ${latest.vocScore.toFixed(0)})`);
  if (qualityClass(no2Q).includes("poor")) alerts.push(`NO₂ elevated (${fmt(latest.no2Change, 1)}%)`);
  if (qualityClass(coQ).includes("poor")) alerts.push(`CO elevated (${fmt(latest.coChange, 1)}%)`);

  const banner = $("globalAlertBanner");
  if (banner) {
    if (alerts.length > 0) {
      $("globalAlertText").textContent = "Threshold Alert: " + alerts.join(" · ");
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  }

  // 5. Render Live Charts (last 30 samples for crisp readability)
  renderCharts(rows.slice(-30));
}

// -------------------- LIVE CHARTS (CHART.JS) --------------------
function buildOrUpdateChart(key, canvasId, config) {
  const canvas = $(canvasId);
  if (!canvas || typeof Chart === "undefined") return;
  if (window.AirSenseState.charts[key]) {
    window.AirSenseState.charts[key].data = config.data;
    window.AirSenseState.charts[key].update("none");
  } else {
    window.AirSenseState.charts[key] = new Chart(canvas.getContext("2d"), config);
  }
}

function renderCharts(recent) {
  const labels = recent.map((r) => formatTimeShort(r.timestamp));

  const commonOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { position: "top", labels: { usePointStyle: true, boxWidth: 8 } }
    },
    scales: {
      x: { grid: { display: false }, ticks: { maxTicksLimit: 8 } },
      y: { grid: { color: "rgba(30, 142, 62, 0.08)" } }
    }
  };

  // Chart 1: Overview (Dust, VOC Score, CO2/10)
  buildOrUpdateChart("overview", "overviewChart", {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "VOC Score (0-100)",
          data: recent.map((r) => r.vocScore),
          borderColor: "#1E8E3E",
          backgroundColor: "rgba(30, 142, 62, 0.12)",
          fill: true,
          tension: 0.35,
          pointRadius: 2
        },
        {
          label: "Dust (µg/m³)",
          data: recent.map((r) => r.dust),
          borderColor: "#007B83",
          backgroundColor: "rgba(0, 123, 131, 0.08)",
          fill: false,
          tension: 0.35,
          pointRadius: 2
        },
        {
          label: "CO₂ (×10 ppm)",
          data: recent.map((r) => (r.co2 !== null ? Number((r.co2 / 10).toFixed(1)) : null)),
          borderColor: "#E37400",
          borderDash: [5, 4],
          fill: false,
          tension: 0.35,
          pointRadius: 2
        }
      ]
    },
    options: commonOptions
  });

  // Chart 2: BME680 VOC KOhm & Temperature
  buildOrUpdateChart("bme", "bmeChart", {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "VOC Resistance (KOhm)",
          data: recent.map((r) => r.vocKohm),
          borderColor: "#1E8E3E",
          backgroundColor: "rgba(30, 142, 62, 0.12)",
          fill: true,
          tension: 0.35,
          pointRadius: 2
        },
        {
          label: "Temp (°C)",
          data: recent.map((r) => r.temp),
          borderColor: "#1967D2",
          fill: false,
          tension: 0.35,
          pointRadius: 2
        }
      ]
    },
    options: commonOptions
  });

  // Chart 3: NO2 & CO Change (%)
  buildOrUpdateChart("gas", "gasChart", {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "NO₂ Change (%)",
          data: recent.map((r) => r.no2Change),
          borderColor: "#B06000",
          backgroundColor: "rgba(176, 96, 0, 0.10)",
          fill: true,
          tension: 0.35,
          pointRadius: 2
        },
        {
          label: "CO Change (%)",
          data: recent.map((r) => r.coChange),
          borderColor: "#C5221F",
          backgroundColor: "rgba(197, 34, 31, 0.08)",
          fill: true,
          tension: 0.35,
          pointRadius: 2
        }
      ]
    },
    options: commonOptions
  });
}

// -------------------- AUTO-REFRESH & BOOT --------------------
function setupAutoRefresh() {
  if (window.AirSenseState.refreshTimer) {
    clearInterval(window.AirSenseState.refreshTimer);
    window.AirSenseState.refreshTimer = null;
  }
  const select = $("autoRefreshSelect");
  const ms = select ? Number(select.value) : 30000;
  if (ms > 0) {
    window.AirSenseState.refreshTimer = setInterval(fetchLiveAirData, ms);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const apiBox = $("inputApiUrl");
  if (apiBox) apiBox.value = GAS_API_URL;

  const btnRefresh = $("btnRefresh");
  if (btnRefresh) btnRefresh.addEventListener("click", fetchLiveAirData);

  const autoSelect = $("autoRefreshSelect");
  if (autoSelect) autoSelect.addEventListener("change", setupAutoRefresh);

  const limitSelect = $("analyticsLimit");
  if (limitSelect) limitSelect.addEventListener("change", fetchLiveAirData);

  // Resize charts cleanly when switching to Sensors tab
  window.addEventListener("airsense:tabchange", () => {
    setTimeout(() => {
      Object.values(window.AirSenseState.charts).forEach((ch) => ch && ch.resize());
    }, 100);
  });

  fetchLiveAirData();
  setupAutoRefresh();
});
/* =========================================================
   AirSense V3 — app.js (PART 2: Map, Soil, Analytics, CPCB,
   CSV/PDF Export & ESP32-S3 Remote Control)
   ========================================================= */

(() => {
  const state = window.AirSenseState;
  const API = state.apiUrl;

  // Map instance & marker layers
  let airMap = null;
  let airMarkerLayer = null;
  let soilMarkerLayer = null;

  // -------------------- 1. INTERACTIVE MAP & GPS --------------------
  function initMapIfNeeded() {
    const mapEl = $("airMap");
    if (!mapEl || typeof L === "undefined" || airMap) return;

    // Default center: Tiruchirappalli, TN (auto-centers once GPS arrives)
    airMap = L.map("airMap").setView([10.7905, 78.7047], 12);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors"
    }).addTo(airMap);

    airMarkerLayer = L.layerGroup().addTo(airMap);
    soilMarkerLayer = L.layerGroup().addTo(airMap);
  }

  function makeCircleIcon(color, border = "#ffffff") {
    return L.divIcon({
      className: "custom-pin",
      html: `<div style="width:16px;height:16px;border-radius:50%;background:${color};border:2.5px solid ${border};box-shadow:0 2px 8px rgba(0,0,0,0.35);"></div>`,
      iconSize: [16, 16],
      iconAnchor: [8, 8]
    });
  }

  function updateGpsAndAirMap(rows) {
    // Find latest row that has a valid GPS fix
    const validGpsRows = rows.filter(
      (r) => r.lat !== null && r.lon !== null && r.lat !== 0 && r.lon !== 0
    );
    const latestGps = validGpsRows.length ? validGpsRows[validGpsRows.length - 1] : null;
    const latestAny = rows.length ? rows[rows.length - 1] : null;

    if ($("gpsLat")) $("gpsLat").textContent = latestGps ? latestGps.lat.toFixed(6) : "--";
    if ($("gpsLon")) $("gpsLon").textContent = latestGps ? latestGps.lon.toFixed(6) : "--";
    if ($("gpsAlt")) $("gpsAlt").textContent = latestGps && latestGps.alt !== null ? `${latestGps.alt.toFixed(1)} m` : "-- m";
    if ($("gpsSats")) $("gpsSats").textContent = latestAny && latestAny.sats !== null ? latestAny.sats : "--";
    if ($("gpsFix")) $("gpsFix").textContent = latestAny && latestAny.fix ? latestAny.fix : (latestGps ? "Valid Fix" : "No Fix");

    const btnMaps = $("btnOpenMaps");
    if (btnMaps) {
      if (latestGps) {
        btnMaps.href = latestGps.mapsLink || `https://www.google.com/maps?q=${latestGps.lat},${latestGps.lon}`;
        btnMaps.style.pointerEvents = "auto";
        btnMaps.style.opacity = "1";
      } else {
        btnMaps.href = "#";
        btnMaps.style.pointerEvents = "none";
        btnMaps.style.opacity = "0.5";
      }
    }

    initMapIfNeeded();
    if (!airMap || !airMarkerLayer) return;

    airMarkerLayer.clearLayers();

    // Plot last 20 GPS points (green trail + bright latest pin)
    const points = validGpsRows.slice(-20);
    points.forEach((p, idx) => {
      const isLast = idx === points.length - 1;
      const pinColor = isLast ? "#1E8E3E" : "#66BB6A";
      const marker = L.marker([p.lat, p.lon], { icon: makeCircleIcon(pinColor) });
      marker.bindPopup(`
        <strong>${isLast ? "Latest AirSense Point" : "AirSense Reading"}</strong><br/>
        Time: ${p.timestamp ? p.timestamp.toLocaleString() : "--"}<br/>
        Dust: <b>${fmt(p.dust, 1)} µg/m³</b> · CO₂: <b>${fmt(p.co2, 0)} ppm</b><br/>
        VOC Score: <b>${fmt(p.vocScore, 0)}</b> · Temp: <b>${fmt(p.temp, 1)} °C</b>
      `);
      marker.addTo(airMarkerLayer);
    });

    if (latestGps) {
      airMap.setView([latestGps.lat, latestGps.lon], Math.max(airMap.getZoom(), 14));
    }
  }

  // -------------------- 2. SOIL DATA (READ, MAP & SAVE) --------------------
  function normalizeSoilRow(raw) {
    return {
      siteId: getCol(raw, "Site ID", "SiteID", "siteId"),
      location: getCol(raw, "Location Name", "Location", "location"),
      traffic: getCol(raw, "Traffic Category", "Traffic", "traffic"),
      lat: num(getCol(raw, "Latitude", "Lat", "lat")),
      lon: num(getCol(raw, "Longitude", "Lon", "lon")),
      ph: getCol(raw, "pH", "ph"),
      ec: getCol(raw, "EC (dS/m)", "EC", "ec"),
      om: getCol(raw, "Organic Matter (%)", "OM (%)", "OM", "om"),
      pb: getCol(raw, "Pb (mg/kg)", "Pb", "pb"),
      cd: getCol(raw, "Cd (mg/kg)", "Cd", "cd"),
      cr: getCol(raw, "Cr (mg/kg)", "Cr", "cr"),
      ni: getCol(raw, "Ni (mg/kg)", "Ni", "ni"),
      cu: getCol(raw, "Cu (mg/kg)", "Cu", "cu"),
      zn: getCol(raw, "Zn (mg/kg)", "Zn", "zn"),
      notes: getCol(raw, "Field Notes", "Notes", "notes")
    };
  }

  async function fetchSoilData() {
    try {
      const res = await fetch(`${API}?action=readSoil&_t=${Date.now()}`);
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data) ? data : (Array.isArray(data.data) ? data.data : []);
      state.soilRows = list.map(normalizeSoilRow);
      renderSoilTableAndPins(state.soilRows);
    } catch (err) {
      console.warn("Soil read skipped/error:", err);
    }
  }

  function renderSoilTableAndPins(rows) {
    const tbody = $("soilTableBody");
    if (tbody) {
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">No soil samples recorded yet.</td></tr>`;
      } else {
        tbody.innerHTML = rows
          .slice()
          .reverse()
          .map(
            (s) => `
            <tr>
              <td><strong>${s.siteId || "--"}</strong></td>
              <td>${s.location || "--"}</td>
              <td>${s.traffic || "--"}</td>
              <td>${s.ph !== "" ? s.ph : "--"}</td>
              <td>${s.ec !== "" ? s.ec : "--"}</td>
              <td>${s.om !== "" ? s.om : "--"}</td>
              <td>${s.pb !== "" ? s.pb : "--"}</td>
              <td>${s.cd !== "" ? s.cd : "--"}</td>
              <td>${s.cr !== "" ? s.cr : "--"}</td>
              <td>${s.zn !== "" ? s.zn : "--"}</td>
            </tr>`
          )
          .join("");
      }
    }

    initMapIfNeeded();
    if (!airMap || !soilMarkerLayer) return;
    soilMarkerLayer.clearLayers();

    rows.forEach((s) => {
      if (s.lat !== null && s.lon !== null && s.lat !== 0 && s.lon !== 0) {
        const marker = L.marker([s.lat, s.lon], { icon: makeCircleIcon("#8D4E2A") });
        marker.bindPopup(`
          <strong>Soil Sample: ${s.siteId || "Site"}</strong><br/>
          ${s.location || ""} (${s.traffic || ""})<br/>
          pH: <b>${s.ph || "--"}</b> · EC: <b>${s.ec || "--"}</b> · OM: <b>${s.om || "--"}%</b><br/>
          Pb: ${s.pb || "--"} · Cd: ${s.cd || "--"} · Cr: ${s.cr || "--"} · Zn: ${s.zn || "--"} mg/kg
        `);
        marker.addTo(soilMarkerLayer);
      }
    });
  }

  function setupSoilForm() {
    const btnUseGps = $("btnUseCurrentGps");
    if (btnUseGps) {
      btnUseGps.addEventListener("click", () => {
        const valid = state.airRows.filter((r) => r.lat && r.lon && r.lat !== 0);
        if (valid.length) {
          const last = valid[valid.length - 1];
          $("soilLat").value = last.lat.toFixed(6);
          $("soilLon").value = last.lon.toFixed(6);
          $("soilFormMsg").textContent = "Filled from latest ESP32 GPS fix.";
          return;
        }
        // Fallback to phone/browser GPS
        if (navigator.geolocation) {
          $("soilFormMsg").textContent = "Fetching device GPS...";
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              $("soilLat").value = pos.coords.latitude.toFixed(6);
              $("soilLon").value = pos.coords.longitude.toFixed(6);
              $("soilFormMsg").textContent = "Filled from browser/phone GPS.";
            },
            () => {
              $("soilFormMsg").textContent = "GPS unavailable — enter coordinates manually.";
            }
          );
        }
      });
    }

    const form = $("soilForm");
    if (!form) return;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("btnSubmitSoil");
      const msg = $("soilFormMsg");
      const fd = new FormData(form);
      const payload = {
        action: "addSoil",
        siteId: fd.get("siteId"),
        location: fd.get("location"),
        traffic: fd.get("traffic"),
        lat: fd.get("lat"),
        lon: fd.get("lon"),
        ph: fd.get("ph"),
        ec: fd.get("ec"),
        om: fd.get("om"),
        pb: fd.get("pb"),
        cd: fd.get("cd"),
        cr: fd.get("cr"),
        ni: fd.get("ni"),
        cu: fd.get("cu"),
        zn: fd.get("zn"),
        notes: fd.get("notes")
      };

      btn.disabled = true;
      msg.textContent = "Saving to Google Sheet...";

      try {
        // text/plain avoids CORS preflight issues with Google Apps Script
        const res = await fetch(`${API}?action=addSoil`, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(payload)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        msg.textContent = "Saved to SoilData sheet successfully!";
        form.reset();
        await fetchSoilData();
      } catch (err) {
        console.error("Soil save error:", err);
        msg.textContent = "Save failed — check Apps Script deployment.";
      } finally {
        btn.disabled = false;
      }
    });
  }

  // -------------------- 3. ANALYTICS, CPCB & RAW TABLE --------------------
  function renderAnalytics(rows) {
    const statsBody = $("statsTableBody");
    if (!statsBody) return;

    if (!rows.length) {
      statsBody.innerHTML = `<tr><td colspan="5" class="empty-cell">Waiting for live data...</td></tr>`;
      return;
    }

    const metrics = [
      { label: "BME680 · VOC Score (0-100)", key: "vocScore", digits: 0 },
      { label: "BME680 · VOC Resistance (KOhm)", key: "vocKohm", digits: 2 },
      { label: "GP2Y1010 · Dust (µg/m³)", key: "dust", digits: 1 },
      { label: "SCD4x · CO₂ (ppm)", key: "co2", digits: 0 },
      { label: "SEN0574 · NO₂ (est. ppm)", key: "no2ppm", digits: 2 },
      { label: "SEN0564 · CO (est. ppm)", key: "coppm", digits: 2 },
      { label: "BME680 · Temperature (°C)", key: "temp", digits: 1 },
      { label: "BME680 · Humidity (%)", key: "hum", digits: 1 },
      { label: "BME680 · Pressure (hPa)", key: "pres", digits: 1 }
    ];

    statsBody.innerHTML = metrics
      .map((m) => {
        const vals = rows.map((r) => r[m.key]).filter((v) => v !== null && Number.isFinite(v));
        if (!vals.length) {
          return `<tr><td>${m.label}</td><td>--</td><td>--</td><td>--</td><td>--</td></tr>`;
        }
        const min = Math.min(...vals);
        const max = Math.max(...vals);
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const latest = vals[vals.length - 1];
        return `
          <tr>
            <td><strong>${m.label}</strong></td>
            <td>${min.toFixed(m.digits)}</td>
            <td>${avg.toFixed(m.digits)}</td>
            <td>${max.toFixed(m.digits)}</td>
            <td><strong>${latest.toFixed(m.digits)}</strong></td>
          </tr>`;
      })
      .join("");
  }

  function renderCpcbComparison(rows) {
    if (!rows.length) return;
    const latest = rows[rows.length - 1];

    const dustQ = getDustQuality(latest.dust);
    const no2Q = getGasChangeQuality(latest.no2Change, latest.no2Quality);
    const coQ = getGasChangeQuality(latest.coChange, latest.coQuality);
    const co2Q = getCo2Quality(latest.co2, latest.co2Quality);
    const vocQ = getVocQuality(latest.vocScore, latest.vocQuality);

    $("cpcb-dust-live").textContent = `${fmt(latest.dust, 1)} µg/m³`;
    $("cpcb-no2-live").textContent = `${fmt(latest.no2ppm, 2)} ppm (${fmt(latest.no2Change, 1)}%)`;
    $("cpcb-co-live").textContent = `${fmt(latest.coppm, 2)} ppm (${fmt(latest.coChange, 1)}%)`;
    $("cpcb-co2-live").textContent = `${fmt(latest.co2, 0)} ppm`;
    $("cpcb-voc-live").textContent = `${fmt(latest.vocScore, 0)} / 100`;

    function makeStatusHtml(label, liveVal, refInputId, unit) {
      let extra = "";
      if (refInputId && liveVal !== null) {
        const refVal = num($(refInputId)?.value);
        if (refVal !== null) {
          const diff = liveVal - refVal;
          const sign = diff >= 0 ? "+" : "";
          extra = ` <small class="muted-text">(Δ ${sign}${diff.toFixed(2)} ${unit})</small>`;
        }
      }
      return `<span class="badge ${qualityClass(label)}">${label}</span>${extra}`;
    }

    $("cpcb-dust-status").innerHTML = makeStatusHtml(dustQ, latest.dust, "refDust", "µg/m³");
    $("cpcb-no2-status").innerHTML = makeStatusHtml(no2Q, latest.no2ppm, "refNo2", "ppm");
    $("cpcb-co-status").innerHTML = makeStatusHtml(coQ, latest.coppm, "refCo", "ppm");
    $("cpcb-co2-status").innerHTML = makeStatusHtml(co2Q, null, null, "");
    $("cpcb-voc-status").innerHTML = makeStatusHtml(vocQ, null, null, "");
  }

  function renderRawTable(rows) {
    const tbody = $("rawTableBody");
    if (!tbody) return;

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">No records loaded yet.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .slice(-50)
      .reverse()
      .map((r) => {
        const gpsStr = r.lat && r.lon && r.lat !== 0 ? `${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}` : "--";
        return `
          <tr>
            <td>${r.timestamp ? r.timestamp.toLocaleString() : "--"}</td>
            <td>${fmt(r.temp, 1)} °C</td>
            <td>${fmt(r.hum, 1)} %</td>
            <td>${fmt(r.vocScore, 0)}</td>
            <td>${fmt(r.dust, 1)}</td>
            <td>${fmt(r.co2, 0)}</td>
            <td>${fmt(r.no2ppm, 2)}</td>
            <td>${fmt(r.coppm, 2)}</td>
            <td>${gpsStr}</td>
          </tr>`;
      })
      .join("");
  }

  // -------------------- 4. REAL CSV & PRINT/PDF EXPORT --------------------
  function exportAirDataCsv() {
    const rows = state.airRows;
    if (!rows.length) {
      alert("No sensor readings loaded yet to export.");
      return;
    }

    // Use exact Google Sheet headers from raw objects
    const headers = Object.keys(rows[0].raw);
    const escapeCsv = (v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const csvLines = [
      headers.map(escapeCsv).join(","),
      ...rows.map((r) => headers.map((h) => escapeCsv(r.raw[h])).join(","))
    ];

    const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `AirSense_Research_Data_${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // -------------------- 5. REMOTE CONTROL (START/STOP + INTERVAL) --------------------
  async function loadRemoteConfig() {
    const msg = $("configStatusMsg");
    try {
      const res = await fetch(`${API}?action=getConfig&_t=${Date.now()}`);
      if (!res.ok) return;
      const cfg = await res.json();

      const interval = num(
        cfg.interval ?? cfg.intervalSeconds ?? cfg.LoggingInterval ?? cfg.Interval,
        60
      );
      const rawEnabled =
        cfg.enabled ?? cfg.monitoringEnabled ?? cfg.MonitoringEnabled ?? true;
      const enabled =
        typeof rawEnabled === "boolean"
          ? rawEnabled
          : String(rawEnabled).toLowerCase() !== "false" && String(rawEnabled) !== "0";

      state.config = { intervalSeconds: interval, enabled };

      if ($("inputInterval")) $("inputInterval").value = interval;
      if ($("toggleMonitoring")) $("toggleMonitoring").checked = enabled;
      if (msg) msg.textContent = `Synced with device (${enabled ? "Active" : "Paused"} · ${interval}s)`;
    } catch (err) {
      console.warn("Config load error:", err);
    }
  }

  async function saveRemoteConfig() {
    const btn = $("btnSaveConfig");
    const msg = $("configStatusMsg");
    const interval = Math.max(5, Number($("inputInterval")?.value) || 60);
    const enabled = Boolean($("toggleMonitoring")?.checked);

    btn.disabled = true;
    msg.textContent = "Updating Google Sheet Config...";

    try {
      const qs = new URLSearchParams({
        action: "setConfig",
        interval: String(interval),
        intervalSeconds: String(interval),
        enabled: String(enabled),
        monitoringEnabled: String(enabled)
      });
      const res = await fetch(`${API}?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      state.config = { intervalSeconds: interval, enabled };
      msg.textContent = `Saved! ESP32 will sync (${enabled ? "Running" : "Paused"} · ${interval}s)`;
    } catch (err) {
      console.error("Config save error:", err);
      msg.textContent = "Failed to update Config — check internet.";
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------- HOOK EVERYTHING ON BOOT --------------------
  state.onAirDataHooks.push((rows) => {
    updateGpsAndAirMap(rows);
    renderAnalytics(rows);
    renderCpcbComparison(rows);
    renderRawTable(rows);
  });

  document.addEventListener("DOMContentLoaded", () => {
    setupSoilForm();
    loadRemoteConfig();
    fetchSoilData();

    // CSV & PDF Export buttons
    $("btnExportCsv")?.addEventListener("click", exportAirDataCsv);
    $("btnPrintReport")?.addEventListener("click", () => window.print());

    // Live CPCB station comparison inputs
    ["refDust", "refNo2", "refCo"].forEach((id) => {
      $(id)?.addEventListener("input", () => renderCpcbComparison(state.airRows));
    });

    // Preset Interval Chips (15s, 1m, 5m, 15m)
    document.querySelectorAll(".chip-btn[data-sec]").forEach((chip) => {
      chip.addEventListener("click", () => {
        if ($("inputInterval")) $("inputInterval").value = chip.dataset.sec;
      });
    });

    // Save Remote Config button
    $("btnSaveConfig")?.addEventListener("click", saveRemoteConfig);

    // Fix Leaflet map size whenever Map & Soil tab is opened
    window.addEventListener("airsense:tabchange", (e) => {
      if (e.detail === "map-soil") {
        initMapIfNeeded();
        setTimeout(() => {
          if (airMap) airMap.invalidateSize();
          updateGpsAndAirMap(state.airRows);
          renderSoilTableAndPins(state.soilRows);
        }, 150);
      }
    });
  });
})();
// Register PWA Service Worker
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("ServiceWorker registration skipped:", err);
    });
  });
}