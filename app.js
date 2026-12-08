/**
 * 澳門公共停車場實時車位資訊系統
 * 資料來源：澳門特別行政區政府數據開放平台 (交通事務局 DSAT)
 * 地圖底圖：OpenFreeMap (MapLibre GL JS)
 */

const DSAT_APPCODE = "09d43a591fba407fb862412970667de4";
const REALTIME_API_URL = "https://dsat.apigateway.data.gov.mo/car_park_maintance";
const DETAIL_API_URL = "https://dsat.apigateway.data.gov.mo/car_park_detail";
const REFRESH_INTERVAL_MS = 15000;

// Macao Science Center coordinates [lng, lat]
const MSC_COORDS = [113.5566, 22.1862];
const MACAU_DEFAULT_CENTER = [113.556, 22.168];
const MACAU_DEFAULT_ZOOM = 12.3;

const CAR_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
  <path d="M5 17h14v-5l-2-5H7l-2 5v5Z"></path>
  <circle cx="7.5" cy="17" r="1.8"></circle>
  <circle cx="16.5" cy="17" r="1.8"></circle>
</svg>`;

const MOTO_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
  <circle cx="5.5" cy="16.5" r="2.5"></circle>
  <circle cx="18.5" cy="16.5" r="2.5"></circle>
  <path d="M8 16.5h5l3-6h-4l-2 3H7"></path>
  <path d="M14 7.5h3l1.5 3"></path>
</svg>`;

const state = {
  detailsById: {},
  carparks: [],
  filtered: [],
  selectedId: null,
  viewMode: "split",
  zoneFilter: "ALL",
  availFilter: "all",
  sortBy: "car_desc",
  searchQuery: "",
  alwaysShowLabels: false,
  isLive: false,
  map: null,
  markersById: new Map(),
  activePopup: null,
};

/* ==================== Helpers ==================== */
function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseCount(rawVal, inMaintenance = false) {
  const trimmed = (rawVal ?? "").toString().trim();
  if (inMaintenance) {
    return { value: null, status: "full", display: "維護", statusText: "維護中" };
  }
  if (trimmed === "" || !/^-?\d+$/.test(trimmed)) {
    return { value: null, status: "na", display: "—", statusText: "不設" };
  }
  const num = Math.max(0, parseInt(trimmed, 10));
  if (num === 0) {
    return { value: 0, status: "full", display: "0", statusText: "已滿" };
  }
  if (num <= 10) {
    return { value: num, status: "low", display: String(num), statusText: "緊張" };
  }
  return { value: num, status: "ample", display: String(num), statusText: "充足" };
}

function getZoneClass(zone) {
  if (zone === "澳門") return "zone-macau";
  if (zone === "氹仔") return "zone-taipa";
  if (zone === "路環") return "zone-coloane";
  return "";
}

/* ==================== XML Parsing ==================== */
function parseRealtimeXml(xmlString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, "text/xml");
  const nodes = doc.querySelectorAll("Car_park_info");
  const items = [];
  nodes.forEach((node) => {
    items.push({
      id: (node.getAttribute("ID") || "").trim(),
      name: (node.getAttribute("name") || "").trim(),
      eName: (node.getAttribute("CP_EName") || "").trim(),
      pName: (node.getAttribute("CP_PName") || "").trim(),
      carCnt: (node.getAttribute("Car_CNT") || "").trim(),
      mbCnt: (node.getAttribute("MB_CNT") || "").trim(),
      elcCnt: (node.getAttribute("ELC_CNT") || "").trim(),
      dcCnt: (node.getAttribute("DC_CNT") || "").trim(),
      time: (node.getAttribute("Time") || "").trim(),
      maintenance: (node.getAttribute("maintenance") || "0").trim(),
    });
  });
  return items;
}

function parseDetailXml(xmlString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, "text/xml");
  const nodes = doc.querySelectorAll("Car_park_info");
  const details = {};
  nodes.forEach((node) => {
    const id = (node.getAttribute("CP_ID") || "").trim();
    if (!id) return;
    const lat = parseFloat((node.getAttribute("X_coords") || "0").trim());
    const lng = parseFloat((node.getAttribute("Y_coords") || "0").trim());
    details[id] = {
      id,
      nameC: (node.getAttribute("NameC") || "").trim(),
      nameP: (node.getAttribute("NameP") || "").trim(),
      nameE: (node.getAttribute("NameE") || "").trim(),
      locationC: (node.getAttribute("LocationC") || "").trim(),
      entryC: (node.getAttribute("CarParkEntryC") || "").trim(),
      contact: (node.getAttribute("ContactNo") || "").trim(),
      lat: Number.isFinite(lat) ? lat : 0,
      lng: Number.isFinite(lng) ? lng : 0,
      zoneC: (node.getAttribute("zone_C") || "").trim(),
      subdistrictC: (node.getAttribute("subdistrict_C") || "").trim(),
      carPriceC: (node.getAttribute("Lcar_price_C") || "").trim(),
      motoPriceC: (node.getAttribute("moto_price_C") || "").trim(),
    };
  });
  return details;
}

/* ==================== Data Fetching ==================== */
async function loadFallbackData() {
  try {
    const res = await fetch("data/fallback.json", { cache: "no-cache" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchDsatXml(directUrl, proxyPath) {
  // 1. Direct CORS call to DSAT API Gateway
  try {
    const res = await fetch(directUrl, {
      headers: { Authorization: `APPCODE ${DSAT_APPCODE}` },
      cache: "no-store",
    });
    if (res.ok) {
      const txt = await res.text();
      if (txt.includes("<CarPark")) return txt;
    }
  } catch {
    // Fallback to local proxy if available
  }

  // 2. Optional local server.py proxy fallback
  const proxyRes = await fetch(proxyPath, { cache: "no-store" });
  if (proxyRes.ok) {
    const txt = await proxyRes.text();
    if (txt.includes("<CarPark")) return txt;
  }
  throw new Error("Unable to fetch live DSAT XML");
}

function mergeDatasets(realtimeItems) {
  return realtimeItems.map((rt) => {
    const detail = state.detailsById[rt.id] || {};
    const inMaint = rt.maintenance === "1";
    const car = parseCount(rt.carCnt, inMaint);
    const moto = parseCount(rt.mbCnt, inMaint);

    const hasValidCoords =
      detail.lat &&
      detail.lng &&
      detail.lat > 22.05 &&
      detail.lat < 22.25 &&
      detail.lng > 113.48 &&
      detail.lng < 113.65;

    return {
      id: rt.id,
      name: rt.name || detail.nameC || `停車場 #${rt.id}`,
      pName: rt.pName || detail.nameP || rt.eName || "",
      eName: rt.eName || detail.nameE || "",
      zone: detail.zoneC || "澳門",
      subdistrict: detail.subdistrictC || "",
      location: detail.locationC || "",
      entry: detail.entryC || "",
      contact: detail.contact || "",
      carPrice: detail.carPriceC || "",
      motoPrice: detail.motoPriceC || "",
      lat: hasValidCoords ? detail.lat : null,
      lng: hasValidCoords ? detail.lng : null,
      car,
      moto,
      elcCnt: rt.elcCnt && /^\d+$/.test(rt.elcCnt) ? parseInt(rt.elcCnt, 10) : null,
      dcCnt: rt.dcCnt && /^\d+$/.test(rt.dcCnt) ? parseInt(rt.dcCnt, 10) : null,
      time: rt.time || "",
      inMaint,
    };
  });
}

async function refreshRealtimeData(isManual = false) {
  const refreshBtn = document.getElementById("refreshBtn");
  const statusDot = document.getElementById("statusDot");
  const lastUpdatedText = document.getElementById("lastUpdatedText");

  if (isManual && refreshBtn) {
    refreshBtn.classList.add("spinning");
  }

  try {
    const xml = await fetchDsatXml(REALTIME_API_URL, "/api/realtime");
    const realtimeItems = parseRealtimeXml(xml);
    if (realtimeItems.length > 0) {
      state.carparks = mergeDatasets(realtimeItems);
      state.isLive = true;
      statusDot.classList.remove("fallback");
      const nowStr = new Date().toLocaleTimeString("zh-HK", { hour12: false });
      lastUpdatedText.textContent = `實時同步 · ${nowStr}`;
      applyFiltersAndRender();
    }
  } catch {
    if (state.carparks.length === 0 && state.fallbackRealtime) {
      state.carparks = mergeDatasets(state.fallbackRealtime);
      applyFiltersAndRender();
    }
    state.isLive = false;
    statusDot.classList.add("fallback");
    lastUpdatedText.textContent = "離線備援資料（連線重試中）";
  } finally {
    if (refreshBtn) {
      setTimeout(() => refreshBtn.classList.remove("spinning"), 350);
    }
  }
}

/* ==================== Filtering & Sorting ==================== */
function applyFiltersAndRender(shouldFitZone = false) {
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = state.carparks.filter((cp) => {
    if (state.zoneFilter !== "ALL" && cp.zone !== state.zoneFilter) {
      return false;
    }

    if (state.availFilter === "car_avail" && !(cp.car.value > 0)) {
      return false;
    }
    if (state.availFilter === "moto_avail" && !(cp.moto.value > 0)) {
      return false;
    }
    if (state.availFilter === "both_avail" && !(cp.car.value > 0 && cp.moto.value > 0)) {
      return false;
    }

    if (q) {
      const haystack = [
        cp.name,
        cp.pName,
        cp.eName,
        cp.zone,
        cp.subdistrict,
        cp.location,
        cp.entry,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });

  filtered.sort((a, b) => {
    if (state.sortBy === "car_desc") {
      const av = a.car.value ?? -1;
      const bv = b.car.value ?? -1;
      if (bv !== av) return bv - av;
      return (b.moto.value ?? -1) - (a.moto.value ?? -1);
    }
    if (state.sortBy === "moto_desc") {
      const av = a.moto.value ?? -1;
      const bv = b.moto.value ?? -1;
      if (bv !== av) return bv - av;
      return (b.car.value ?? -1) - (a.car.value ?? -1);
    }
    if (state.sortBy === "zone_asc") {
      const zCmp = a.zone.localeCompare(b.zone, "zh-Hant");
      if (zCmp !== 0) return zCmp;
      return a.name.localeCompare(b.name, "zh-Hant");
    }
    return a.name.localeCompare(b.name, "zh-Hant");
  });

  state.filtered = filtered;
  updateKpis();
  renderTable();
  syncMapMarkers();

  if (shouldFitZone) {
    fitMapToFiltered();
  }
}

function updateKpis() {
  const parksEl = document.getElementById("kpiParks");
  const carEl = document.getElementById("kpiCarSpaces");
  const motoEl = document.getElementById("kpiMotoSpaces");
  const badgeEl = document.getElementById("listCountBadge");

  let totalCar = 0;
  let totalMoto = 0;

  state.filtered.forEach((cp) => {
    if (cp.car.value !== null) totalCar += cp.car.value;
    if (cp.moto.value !== null) totalMoto += cp.moto.value;
  });

  parksEl.textContent = `${state.filtered.length} / ${state.carparks.length}`;
  carEl.textContent = totalCar.toLocaleString("en-US");
  motoEl.textContent = totalMoto.toLocaleString("en-US");
  badgeEl.textContent = `${state.filtered.length} 個停車場`;
}

/* ==================== Table Rendering ==================== */
function renderTable() {
  const tbody = document.getElementById("carparkTableBody");
  if (!tbody) return;

  if (state.filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="5" class="empty-cell">找不到符合篩選條件的停車場，請嘗試調整搜尋關鍵字或篩選條件。</td>
      </tr>`;
    return;
  }

  const rowsHtml = state.filtered
    .map((cp) => {
      const isSelected = cp.id === state.selectedId;
      const zoneClass = getZoneClass(cp.zone);
      const subtitleParts = [cp.subdistrict, cp.location].filter(Boolean);
      const subtitle = subtitleParts.join(" · ") || cp.pName;

      const extraChips = [];
      if (cp.elcCnt !== null) {
        extraChips.push(`<span class="mini-chip">⚡ 充電位 ${cp.elcCnt}</span>`);
      }
      if (cp.dcCnt !== null) {
        extraChips.push(`<span class="mini-chip">♿ 無障礙 ${cp.dcCnt}</span>`);
      }
      if (cp.contact) {
        extraChips.push(`<span class="mini-chip">📞 ${escapeHtml(cp.contact)}</span>`);
      }

      return `
        <tr data-id="${escapeHtml(cp.id)}" class="${isSelected ? "selected" : ""}">
          <td>
            <div class="park-name-cell">
              <div class="park-title-row">
                <span class="park-name">${escapeHtml(cp.name)}</span>
                <span class="zone-tag ${zoneClass}">${escapeHtml(cp.zone)}</span>
                ${cp.inMaint ? '<span class="maint-tag">維護中</span>' : ""}
              </div>
              ${subtitle ? `<div class="park-subtext">${escapeHtml(subtitle)}</div>` : ""}
            </div>
          </td>
          <td class="td-space">
            <div class="vacancy-badge ${cp.car.status}">
              <span class="vacancy-num">${escapeHtml(cp.car.display)}</span>
              <span class="vacancy-status">${escapeHtml(cp.car.statusText)}</span>
            </div>
          </td>
          <td class="td-space">
            <div class="vacancy-badge ${cp.moto.status}">
              <span class="vacancy-num">${escapeHtml(cp.moto.display)}</span>
              <span class="vacancy-status">${escapeHtml(cp.moto.statusText)}</span>
            </div>
          </td>
          <td class="hide-in-split">
            <div class="extra-meta">
              ${extraChips.length ? `<div class="extra-chips">${extraChips.join("")}</div>` : ""}
              <span class="update-time-label">更新：${escapeHtml(cp.time || "實時")}</span>
            </div>
          </td>
          <td class="td-action">
            <button
              type="button"
              class="btn-locate"
              data-locate-id="${escapeHtml(cp.id)}"
              ${!cp.lat ? "disabled" : ""}
              title="在 OpenFreeMap 地圖上標示此停車場"
            >
              定位
            </button>
          </td>
        </tr>`;
    })
    .join("");

  tbody.innerHTML = rowsHtml;
}

/* ==================== OpenFreeMap & Dual Markers ==================== */
function initMap() {
  const map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/liberty",
    center: MACAU_DEFAULT_CENTER,
    zoom: MACAU_DEFAULT_ZOOM,
    attributionControl: true,
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: "metric" }), "bottom-right");

  const updateZoomLabelClass = () => {
    const mapContainer = document.getElementById("map");
    if (!mapContainer) return;
    if (state.alwaysShowLabels || map.getZoom() >= 14.5) {
      mapContainer.classList.add("show-all-labels");
    } else {
      mapContainer.classList.remove("show-all-labels");
    }
  };

  map.on("zoomend", updateZoomLabelClass);
  map.on("load", () => {
    updateZoomLabelClass();
    syncMapMarkers();
  });

  state.map = map;
}

function buildPopupHtml(cp) {
  const zoneClass = getZoneClass(cp.zone);
  const extraLines = [];
  if (cp.elcCnt !== null || cp.dcCnt !== null) {
    const parts = [];
    if (cp.elcCnt !== null) parts.push(`電動車充電位：<strong>${cp.elcCnt}</strong>`);
    if (cp.dcCnt !== null) parts.push(`無障礙車位：<strong>${cp.dcCnt}</strong>`);
    extraLines.push(`<div>${parts.join(" ｜ ")}</div>`);
  }
  if (cp.location) {
    extraLines.push(`<div><strong>位置：</strong>${escapeHtml(cp.location)}</div>`);
  }
  if (cp.entry) {
    extraLines.push(`<div><strong>出入口：</strong>${escapeHtml(cp.entry)}</div>`);
  }
  if (cp.contact) {
    extraLines.push(`<div><strong>電話：</strong>${escapeHtml(cp.contact)}</div>`);
  }

  return `
    <div class="popup-card">
      <div class="popup-header">
        <div class="popup-title-row">
          <h3 class="popup-title">${escapeHtml(cp.name)}</h3>
          <span class="zone-tag ${zoneClass}">${escapeHtml(cp.zone)}</span>
        </div>
        ${cp.pName ? `<p class="popup-subtitle">${escapeHtml(cp.pName)}</p>` : ""}
      </div>

      <div class="popup-spaces-grid">
        <div class="popup-space-box ${cp.car.status}">
          <span class="popup-space-label">${CAR_ICON_SVG} 私家車空位</span>
          <span class="popup-space-val">${escapeHtml(cp.car.display)}</span>
          <span style="font-size:0.7rem;font-weight:600;">${escapeHtml(cp.car.statusText)}</span>
        </div>
        <div class="popup-space-box ${cp.moto.status}">
          <span class="popup-space-label">${MOTO_ICON_SVG} 電單車空位</span>
          <span class="popup-space-val">${escapeHtml(cp.moto.display)}</span>
          <span style="font-size:0.7rem;font-weight:600;">${escapeHtml(cp.moto.statusText)}</span>
        </div>
      </div>

      <div class="popup-details">
        ${extraLines.join("")}
        <div class="popup-time">最後更新：${escapeHtml(cp.time || "實時同步")}</div>
      </div>
    </div>
  `;
}

function createOrUpdateMarker(cp) {
  let record = state.markersById.get(cp.id);

  if (!record) {
    const el = document.createElement("div");
    el.className = "cp-marker";
    el.dataset.id = cp.id;

    el.innerHTML = `
      <div class="cp-marker-label"></div>
      <div class="cp-marker-pill">
        <span class="cp-slot cp-slot-car" title="私家車空位">
          ${CAR_ICON_SVG}
          <span class="cp-car-val"></span>
        </span>
        <span class="cp-slot cp-slot-moto" title="電單車空位">
          ${MOTO_ICON_SVG}
          <span class="cp-moto-val"></span>
        </span>
      </div>
      <div class="cp-marker-tip"></div>
    `;

    el.addEventListener("click", (e) => {
      e.stopPropagation();
      selectCarpark(cp.id, { flyTo: false, scrollRow: true });
    });

    const marker = new maplibregl.Marker({
      element: el,
      anchor: "bottom",
    }).setLngLat([cp.lng, cp.lat]);

    record = { marker, el, onMap: false, data: cp };
    state.markersById.set(cp.id, record);
  }

  record.data = cp;
  const { el } = record;
  el.querySelector(".cp-marker-label").textContent = cp.name;

  const carSlot = el.querySelector(".cp-slot-car");
  carSlot.className = `cp-slot cp-slot-car ${cp.car.status}`;
  el.querySelector(".cp-car-val").textContent = cp.car.display;

  const motoSlot = el.querySelector(".cp-slot-moto");
  motoSlot.className = `cp-slot cp-slot-moto ${cp.moto.status}`;
  el.querySelector(".cp-moto-val").textContent = cp.moto.display;

  el.classList.toggle("is-selected", cp.id === state.selectedId);

  return record;
}

function syncMapMarkers() {
  if (!state.map) return;

  const visibleIds = new Set();

  state.filtered.forEach((cp) => {
    if (!cp.lat || !cp.lng) return;
    visibleIds.add(cp.id);
    const rec = createOrUpdateMarker(cp);
    if (!rec.onMap) {
      rec.marker.addTo(state.map);
      rec.onMap = true;
    }
  });

  state.markersById.forEach((rec, id) => {
    if (!visibleIds.has(id) && rec.onMap) {
      rec.marker.remove();
      rec.onMap = false;
    }
  });

  // Update open popup live if selected car park refreshed
  if (state.activePopup && state.selectedId) {
    const selectedCp = state.carparks.find((c) => c.id === state.selectedId);
    if (selectedCp && visibleIds.has(selectedCp.id)) {
      state.activePopup.setHTML(buildPopupHtml(selectedCp));
    }
  }
}

function selectCarpark(id, { flyTo = true, scrollRow = false, switchFromList = false } = {}) {
  const cp = state.carparks.find((item) => item.id === id);
  if (!cp) return;

  state.selectedId = id;

  // If user clicked "定位" while in list-only mode, switch view so map is visible
  if (switchFromList && state.viewMode === "list") {
    const targetView = window.innerWidth <= 768 ? "map" : "split";
    setViewMode(targetView);
  }

  // Highlight table row
  document.querySelectorAll("#carparkTableBody tr").forEach((tr) => {
    const match = tr.dataset.id === id;
    tr.classList.toggle("selected", match);
    if (match && scrollRow) {
      tr.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  // Highlight marker
  state.markersById.forEach((rec, markerId) => {
    rec.el.classList.toggle("is-selected", markerId === id);
  });

  if (state.map && cp.lat && cp.lng) {
    if (state.activePopup) {
      state.activePopup.remove();
    }

    if (flyTo) {
      state.map.flyTo({
        center: [cp.lng, cp.lat],
        zoom: Math.max(state.map.getZoom(), 15.2),
        duration: 850,
        essential: true,
      });
    }

    const popup = new maplibregl.Popup({
      offset: 36,
      closeButton: true,
      closeOnClick: false,
      maxWidth: "330px",
    })
      .setLngLat([cp.lng, cp.lat])
      .setHTML(buildPopupHtml(cp))
      .addTo(state.map);

    popup.on("close", () => {
      if (state.activePopup === popup) {
        state.activePopup = null;
      }
    });

    state.activePopup = popup;
  }
}

function fitMapToFiltered() {
  if (!state.map) return;
  const coords = state.filtered.filter((c) => c.lat && c.lng).map((c) => [c.lng, c.lat]);
  if (coords.length === 0) return;

  if (coords.length === 1) {
    state.map.flyTo({ center: coords[0], zoom: 15.5, duration: 800 });
    return;
  }

  const bounds = coords.reduce(
    (b, coord) => b.extend(coord),
    new maplibregl.LngLatBounds(coords[0], coords[0])
  );
  state.map.fitBounds(bounds, { padding: 58, maxZoom: 15.2, duration: 800 });
}

/* ==================== View Mode & UI Events ==================== */
function setViewMode(mode) {
  state.viewMode = mode;
  const workspace = document.getElementById("workspace");
  workspace.className = `workspace mode-${mode}`;

  document.querySelectorAll(".view-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === mode);
  });

  if (state.map && mode !== "list") {
    setTimeout(() => state.map.resize(), 60);
  }
}

function bindEvents() {
  // View mode tabs
  document.querySelectorAll(".view-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      setViewMode(btn.dataset.view);
    });
  });

  // Refresh button
  document.getElementById("refreshBtn").addEventListener("click", () => {
    refreshRealtimeData(true);
  });

  // Search box
  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    applyFiltersAndRender(false);
  });

  // Zone pills
  document.querySelectorAll(".zone-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".zone-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.zoneFilter = btn.dataset.zone;
      applyFiltersAndRender(true);
    });
  });

  // Availability filter
  document.getElementById("availFilter").addEventListener("change", (e) => {
    state.availFilter = e.target.value;
    applyFiltersAndRender(false);
  });

  // Sort control
  document.getElementById("sortSelect").addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    applyFiltersAndRender(false);
  });

  // Table row & locate button clicks
  document.getElementById("carparkTableBody").addEventListener("click", (e) => {
    const locateBtn = e.target.closest("[data-locate-id]");
    if (locateBtn) {
      e.stopPropagation();
      selectCarpark(locateBtn.dataset.locateId, {
        flyTo: true,
        scrollRow: false,
        switchFromList: true,
      });
      return;
    }

    const row = e.target.closest("tr[data-id]");
    if (row && row.dataset.id) {
      selectCarpark(row.dataset.id, {
        flyTo: true,
        scrollRow: false,
        switchFromList: false,
      });
    }
  });

  // OpenFreeMap basemap style switcher
  document.getElementById("mapStyleSelect").addEventListener("change", (e) => {
    if (state.map) {
      state.map.setStyle(e.target.value);
    }
  });

  // Toggle permanent car park labels on map
  document.getElementById("toggleLabels").addEventListener("change", (e) => {
    state.alwaysShowLabels = e.target.checked;
    const mapContainer = document.getElementById("map");
    if (mapContainer && state.map) {
      if (state.alwaysShowLabels || state.map.getZoom() >= 14.5) {
        mapContainer.classList.add("show-all-labels");
      } else {
        mapContainer.classList.remove("show-all-labels");
      }
    }
  });

  // Focus Macao Science Center area
  document.getElementById("focusMscBtn").addEventListener("click", () => {
    if (!state.map) return;
    state.map.flyTo({ center: MSC_COORDS, zoom: 15.4, duration: 900 });
    // Also select Macao Science Center car park if present
    const mscPark = state.carparks.find((c) => c.name.includes("科學館"));
    if (mscPark) {
      selectCarpark(mscPark.id, { flyTo: false, scrollRow: true });
    }
  });

  // Reset full Macau bounds
  document.getElementById("resetBoundsBtn").addEventListener("click", () => {
    fitMapToFiltered();
  });
}

/* ==================== Bootstrap ==================== */
async function init() {
  bindEvents();
  initMap();

  // 1. Load local fallback coordinates & snapshot for instant boot
  const fallback = await loadFallbackData();
  if (fallback) {
    state.detailsById = fallback.details || {};
    state.fallbackRealtime = fallback.realtime || [];
    if (state.fallbackRealtime.length > 0) {
      state.carparks = mergeDatasets(state.fallbackRealtime);
      applyFiltersAndRender(false);
    }
  }

  // 2. Refresh static car park metadata in background (captures any new DSAT parks)
  fetchDsatXml(DETAIL_API_URL, "/api/detail")
    .then((detailXml) => {
      const liveDetails = parseDetailXml(detailXml);
      if (Object.keys(liveDetails).length > 0) {
        state.detailsById = { ...state.detailsById, ...liveDetails };
        if (state.carparks.length > 0) {
          refreshRealtimeData(false);
        }
      }
    })
    .catch(() => {});

  // 3. Fetch live real-time parking vacancy immediately + poll every 15s
  await refreshRealtimeData(false);
  setInterval(() => refreshRealtimeData(false), REFRESH_INTERVAL_MS);
}

document.addEventListener("DOMContentLoaded", init);
