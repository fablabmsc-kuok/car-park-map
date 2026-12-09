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
const DETAIL_ZOOM_THRESHOLD = 14.3;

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
  clusterMarkers: [],
  activePopup: null,
  userLocation: null, // { lat, lng, accuracy }
  userMarker: null,
  geoWatchId: null,
  geoToastTimer: null,
  recMode: "car", // "car" | "moto" | "any"
  recCollapsed: false,
  recommendedIds: new Map(), // carparkId -> rank (1..3)
  topRecommended: [],
  isMobile: false,
  deviceType: "desktop", // "desktop" | "mobile"
  autoSwitchedFromSplit: false,
  pendingMapUserFrame: false,
};

/* ==================== Device Detection ==================== */
function detectIsMobileDevice() {
  if (navigator.userAgentData && typeof navigator.userAgentData.mobile === "boolean") {
    if (navigator.userAgentData.mobile) return true;
  }
  const ua = navigator.userAgent || "";
  const mobileUaRegex = /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;
  if (mobileUaRegex.test(ua)) return true;

  // Touch-primary narrow screen or small phone viewport
  const coarseNarrow =
    window.matchMedia &&
    window.matchMedia("(pointer: coarse) and (max-width: 820px)").matches;
  if (coarseNarrow) return true;

  return window.innerWidth <= 768;
}

function applyDeviceDetection(isInitial = false) {
  const isMobile = detectIsMobileDevice();
  const prevIsMobile = state.isMobile;
  state.isMobile = isMobile;
  state.deviceType = isMobile ? "mobile" : "desktop";

  document.documentElement.dataset.device = state.deviceType;
  document.body.classList.toggle("is-mobile", isMobile);
  document.body.classList.toggle("is-desktop", !isMobile);

  const badge = document.getElementById("deviceBadge");
  if (badge) {
    badge.textContent = isMobile ? "📱 手機版" : "💻 電腦版";
    badge.className = `device-badge ${isMobile ? "badge-mobile" : "badge-desktop"}`;
  }

  if (isMobile) {
    // On mobile, avoid stacked split view (which causes page scroll-jank & map scroll-trapping); default cleanly to list view
    if (isInitial || state.viewMode === "split") {
      state.autoSwitchedFromSplit = true;
      setViewMode("list");
    }
  } else if (!isInitial && prevIsMobile && !isMobile && state.autoSwitchedFromSplit) {
    // Restore original desktop split layout if window resized back to desktop
    state.autoSwitchedFromSplit = false;
    setViewMode("split");
  }
}

/* ==================== Helpers ==================== */
function formatPriceLines(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/##|\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part && !/^[-—–\s]+$/.test(part));
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDistance(meters) {
  if (meters == null || !Number.isFinite(meters)) return "";
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function showGeoToast(message, durationMs = 4000) {
  const toast = document.getElementById("geoToast");
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  if (state.geoToastTimer) clearTimeout(state.geoToastTimer);
  if (durationMs > 0) {
    state.geoToastTimer = setTimeout(() => {
      toast.hidden = true;
    }, durationMs);
  }
}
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
      carPriceLines: formatPriceLines(detail.carPriceC),
      motoPriceLines: formatPriceLines(detail.motoPriceC),
      lat: hasValidCoords ? detail.lat : null,
      lng: hasValidCoords ? detail.lng : null,
      distanceMeters:
        hasValidCoords && state.userLocation
          ? haversineMeters(state.userLocation.lat, state.userLocation.lng, detail.lat, detail.lng)
          : null,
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

/* ==================== Nearest Recommended Car Parks ==================== */
function computeRecommendations() {
  state.recommendedIds.clear();
  state.topRecommended = [];

  if (!state.userLocation || state.carparks.length === 0) {
    renderRecommendationStrip();
    updateRecommendationLine();
    return;
  }

  const candidates = state.carparks.filter((cp) => {
    if (cp.inMaint || cp.distanceMeters === null) return false;
    if (state.recMode === "car") return cp.car.value !== null && cp.car.value > 0;
    if (state.recMode === "moto") return cp.moto.value !== null && cp.moto.value > 0;
    return (
      (cp.car.value !== null && cp.car.value > 0) ||
      (cp.moto.value !== null && cp.moto.value > 0)
    );
  });

  // Sort primarily by distance, with a small 45m tie-breaker penalty if spaces are extremely scarce (<=3)
  candidates.sort((a, b) => {
    const aFocusSpaces =
      state.recMode === "car"
        ? a.car.value
        : state.recMode === "moto"
        ? a.moto.value
        : Math.max(a.car.value ?? 0, a.moto.value ?? 0);
    const bFocusSpaces =
      state.recMode === "car"
        ? b.car.value
        : state.recMode === "moto"
        ? b.moto.value
        : Math.max(b.car.value ?? 0, b.moto.value ?? 0);

    const aScore = a.distanceMeters + (aFocusSpaces <= 3 ? 45 : 0);
    const bScore = b.distanceMeters + (bFocusSpaces <= 3 ? 45 : 0);
    return aScore - bScore;
  });

  const top3 = candidates.slice(0, 3);
  top3.forEach((cp, idx) => {
    state.recommendedIds.set(cp.id, idx + 1);
  });
  state.topRecommended = top3;

  renderRecommendationStrip();
  updateRecommendationLine();
}

function renderRecommendationStrip() {
  const strip = document.getElementById("recStrip");
  const grid = document.getElementById("recCardsGrid");
  if (!strip || !grid) return;

  if (!state.userLocation) {
    strip.hidden = true;
    return;
  }

  strip.hidden = false;
  grid.hidden = state.recCollapsed;

  if (state.topRecommended.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1 / -1; font-size: 0.8rem; color: var(--text-secondary); padding: 4px 2px;">
        目前附近暫無符合所選車種且尚有空位的停車場，請嘗試切換上方車種偏好。
      </div>`;
    return;
  }

  grid.innerHTML = state.topRecommended
    .map((cp, idx) => {
      const rank = idx + 1;
      const rankLabel = rank === 1 ? "★ 首選最近推薦" : `推薦 #${rank}`;
      const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${cp.lat},${cp.lng}&travelmode=driving`;

      return `
        <div class="rec-card ${rank === 1 ? "is-top1" : ""}" data-rec-id="${escapeHtml(cp.id)}">
          <div class="rec-card-top">
            <span class="rec-rank-badge">${rankLabel}</span>
            <span class="rec-dist-pill">📍 ${escapeHtml(formatDistance(cp.distanceMeters))}</span>
          </div>
          <div class="rec-card-name" title="${escapeHtml(cp.name)}">${escapeHtml(cp.name)}</div>
          <div class="rec-card-bottom">
            <div class="rec-spaces-inline">
              <span class="rec-mini-slot ${cp.car.status}">🚗 ${escapeHtml(cp.car.display)}</span>
              <span class="rec-mini-slot ${cp.moto.status}">🛵 ${escapeHtml(cp.moto.display)}</span>
            </div>
            <a
              href="${navUrl}"
              target="_blank"
              rel="noopener noreferrer"
              class="rec-nav-link"
              title="開啟 Google 地圖路線導航"
            >
              導航 ↗
            </a>
          </div>
        </div>
      `;
    })
    .join("");
}

function updateRecommendationLine() {
  const map = state.map;
  if (!map || !map.isStyleLoaded()) return;

  const sourceId = "rec-guide-source";
  const layerId = "rec-guide-layer";
  const top1 = state.topRecommended[0];

  const geojson =
    state.userLocation && top1 && top1.lat && top1.lng
      ? {
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [state.userLocation.lng, state.userLocation.lat],
              [top1.lng, top1.lat],
            ],
          },
        }
      : {
          type: "FeatureCollection",
          features: [],
        };

  const existingSource = map.getSource(sourceId);
  if (existingSource) {
    existingSource.setData(geojson);
  } else {
    map.addSource(sourceId, { type: "geojson", data: geojson });
    map.addLayer({
      id: layerId,
      type: "line",
      source: sourceId,
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": "#0284c7",
        "line-width": 3,
        "line-dasharray": [2, 2.2],
        "line-opacity": 0.82,
      },
    });
  }
}

/* ==================== Filtering & Sorting ==================== */
function applyFiltersAndRender(shouldFitZone = false) {
  computeRecommendations();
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
    if (state.sortBy === "distance_asc") {
      const ad = a.distanceMeters ?? Number.POSITIVE_INFINITY;
      const bd = b.distanceMeters ?? Number.POSITIVE_INFINITY;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name, "zh-Hant");
    }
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

      const carFeeHtml = cp.carPriceLines.length
        ? `<div class="fee-list">${cp.carPriceLines
            .map((line) => `<span class="fee-line">${escapeHtml(line)}</span>`)
            .join("")}</div>`
        : `<div class="fee-list fee-empty">無收費資料</div>`;

      const motoFeeHtml = cp.motoPriceLines.length
        ? `<div class="fee-list">${cp.motoPriceLines
            .map((line) => `<span class="fee-line">${escapeHtml(line)}</span>`)
            .join("")}</div>`
        : `<div class="fee-list fee-empty">無收費資料</div>`;

      const distanceBadge =
        cp.distanceMeters !== null
          ? `<span class="distance-tag">📍 ${escapeHtml(formatDistance(cp.distanceMeters))}</span>`
          : "";

      const recRank = state.recommendedIds.get(cp.id);
      const recBadge = recRank
        ? `<span class="rec-tag">★ ${recRank === 1 ? "首選推薦" : `推薦 #${recRank}`}</span>`
        : "";

      return `
        <tr data-id="${escapeHtml(cp.id)}" class="${isSelected ? "selected" : ""}">
          <td>
            <div class="park-name-cell">
              <div class="park-title-row">
                <span class="park-name">${escapeHtml(cp.name)}</span>
                <span class="zone-tag ${zoneClass}">${escapeHtml(cp.zone)}</span>
                ${recBadge}
                ${distanceBadge}
                ${cp.inMaint ? '<span class="maint-tag">維護中</span>' : ""}
              </div>
              ${subtitle ? `<div class="park-subtext">${escapeHtml(subtitle)}</div>` : ""}
            </div>
          </td>
          <td class="td-space">
            <div class="space-cell-stack">
              <span class="mobile-col-label">🚗 私家車空位</span>
              <div class="vacancy-badge ${cp.car.status}">
                <span class="vacancy-num">${escapeHtml(cp.car.display)}</span>
                <span class="vacancy-status">${escapeHtml(cp.car.statusText)}</span>
              </div>
              ${carFeeHtml}
            </div>
          </td>
          <td class="td-space">
            <div class="space-cell-stack">
              <span class="mobile-col-label">🛵 電單車空位</span>
              <div class="vacancy-badge ${cp.moto.status}">
                <span class="vacancy-num">${escapeHtml(cp.moto.display)}</span>
                <span class="vacancy-status">${escapeHtml(cp.moto.statusText)}</span>
              </div>
              ${motoFeeHtml}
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
    if (state.alwaysShowLabels || map.getZoom() >= 14.8) {
      mapContainer.classList.add("show-all-labels");
    } else {
      mapContainer.classList.remove("show-all-labels");
    }
  };

  map.on("zoomend", () => {
    updateZoomLabelClass();
    syncMapMarkers();
  });

  map.on("load", () => {
    updateZoomLabelClass();
    syncMapMarkers();
    updateRecommendationLine();
  });

  map.on("style.load", () => {
    updateRecommendationLine();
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

  const carFeeLinesHtml = cp.carPriceLines.length
    ? cp.carPriceLines.map((l) => `<span class="popup-fee-line">${escapeHtml(l)}</span>`).join("")
    : `<span class="popup-fee-line">不設 / 無收費資料</span>`;

  const motoFeeLinesHtml = cp.motoPriceLines.length
    ? cp.motoPriceLines.map((l) => `<span class="popup-fee-line">${escapeHtml(l)}</span>`).join("")
    : `<span class="popup-fee-line">不設 / 無收費資料</span>`;

  const recRank = state.recommendedIds.get(cp.id);
  const recBadgeHtml = recRank
    ? `<span class="rec-tag">★ ${recRank === 1 ? "首選推薦" : `推薦 #${recRank}`}</span>`
    : "";
  const navUrl =
    cp.lat && cp.lng
      ? `https://www.google.com/maps/dir/?api=1&destination=${cp.lat},${cp.lng}&travelmode=driving`
      : "";

  const distanceHtml =
    cp.distanceMeters !== null
      ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
           <div class="popup-distance-row" style="margin-bottom:0;">📍 距離您的位置：約 ${escapeHtml(
             formatDistance(cp.distanceMeters)
           )}</div>
           ${
             navUrl
               ? `<a href="${navUrl}" target="_blank" rel="noopener noreferrer" class="rec-nav-link">路線導航 ↗</a>`
               : ""
           }
         </div>`
      : "";

  return `
    <div class="popup-card">
      <div class="popup-header">
        <div class="popup-title-row">
          <h3 class="popup-title">${escapeHtml(cp.name)}</h3>
          <span class="zone-tag ${zoneClass}">${escapeHtml(cp.zone)}</span>
          ${recBadgeHtml}
        </div>
        ${cp.pName ? `<p class="popup-subtitle">${escapeHtml(cp.pName)}</p>` : ""}
      </div>

      ${distanceHtml}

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

      <div class="popup-fees-section">
        <div class="popup-fees-heading">收費標準（私家車 / 電單車分開）</div>
        <div class="popup-fees-grid">
          <div class="popup-fee-box">
            <div class="popup-fee-title">${CAR_ICON_SVG} 私家車收費</div>
            ${carFeeLinesHtml}
          </div>
          <div class="popup-fee-box">
            <div class="popup-fee-title">${MOTO_ICON_SVG} 電單車收費</div>
            ${motoFeeLinesHtml}
          </div>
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
      <div class="cp-rec-crown"></div>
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

  const recRank = state.recommendedIds.get(cp.id);
  el.classList.toggle("is-recommended", Boolean(recRank));
  const crownEl = el.querySelector(".cp-rec-crown");
  if (crownEl) {
    crownEl.textContent = recRank === 1 ? "★ 首選推薦" : recRank ? `★ 推薦 #${recRank}` : "";
  }

  return record;
}

function clearClusterMarkers() {
  state.clusterMarkers.forEach((m) => m.remove());
  state.clusterMarkers = [];
}

function hideAllDetailedMarkers() {
  state.markersById.forEach((rec) => {
    if (rec.onMap) {
      rec.marker.remove();
      rec.onMap = false;
    }
  });
}

function updateLegendMode(isClusterMode) {
  const clusterRow = document.getElementById("legendClusterRow");
  const detailRow = document.getElementById("legendDetailRow");
  if (clusterRow) clusterRow.hidden = !isClusterMode;
  if (detailRow) detailRow.hidden = isClusterMode;
}

function buildAreaClusters(carparks, zoom) {
  // Tighter screen radius + subdistrict boundary constraint keeps dots well-distributed and 100% on land
  const radiusPx = zoom < 12.2 ? 42 : zoom < 13.3 ? 34 : 26;
  const radiusSq = radiusPx * radiusPx;

  const projected = carparks.map((cp) => {
    const pt = state.map.project([cp.lng, cp.lat]);
    const areaKey = cp.subdistrict || cp.zone || "澳門";
    return { cp, x: pt.x, y: pt.y, areaKey };
  });

  const clusters = [];
  projected.forEach((item) => {
    let targetCluster = null;
    let bestDistSq = radiusSq;

    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      // Never merge across different subdistricts so each neighborhood keeps its own accurate dot
      if (c.areaKey !== item.areaKey) continue;
      const dx = item.x - c.x;
      const dy = item.y - c.y;
      const dSq = dx * dx + dy * dy;
      if (dSq <= bestDistSq) {
        bestDistSq = dSq;
        targetCluster = c;
      }
    }

    if (targetCluster) {
      const n = targetCluster.items.length;
      targetCluster.x = (targetCluster.x * n + item.x) / (n + 1);
      targetCluster.y = (targetCluster.y * n + item.y) / (n + 1);
      targetCluster.sumLat += item.cp.lat;
      targetCluster.sumLng += item.cp.lng;
      targetCluster.items.push(item.cp);
    } else {
      clusters.push({
        x: item.x,
        y: item.y,
        areaKey: item.areaKey,
        sumLat: item.cp.lat,
        sumLng: item.cp.lng,
        items: [item.cp],
      });
    }
  });

  return clusters.map((c) => {
    const count = c.items.length;
    let totalCar = 0;
    let totalMoto = 0;
    let hasCar = false;
    let hasMoto = false;

    c.items.forEach((cp) => {
      if (cp.car.value !== null) {
        totalCar += cp.car.value;
        hasCar = true;
      }
      if (cp.moto.value !== null) {
        totalMoto += cp.moto.value;
        hasMoto = true;
      }
    });

    const hasAnySpaces = hasCar || hasMoto;
    const totalSpaces = totalCar + totalMoto;
    const avgPerPark = totalSpaces / count;

    let status = "na";
    if (hasAnySpaces) {
      if (totalSpaces === 0 || (count === 1 && hasCar && totalCar === 0 && !hasMoto)) {
        status = "full";
      } else if (avgPerPark <= 12 || (hasCar && totalCar === 0)) {
        status = totalSpaces <= 5 ? "full" : "low";
      } else if (avgPerPark <= 35) {
        status = "low";
      } else {
        status = "ample";
      }
    }

    return {
      lat: c.sumLat / count,
      lng: c.sumLng / count,
      items: c.items,
      count,
      totalCar,
      totalMoto,
      hasCar,
      hasMoto,
      totalSpaces,
      hasAnySpaces,
      status,
      areaLabel: count === 1 ? c.items[0].name : `${c.areaKey}`,
    };
  });
}

function renderClusterMarkers(validCarparks, zoom) {
  hideAllDetailedMarkers();
  clearClusterMarkers();

  const clusters = buildAreaClusters(validCarparks, zoom);

  clusters.forEach((cluster) => {
    const el = document.createElement("div");
    el.className = "cp-cluster";

    const size =
      cluster.count >= 8 ? 54 : cluster.count >= 4 ? 48 : cluster.count >= 2 ? 43 : 38;
    const fontSize =
      cluster.count >= 8 ? 13 : cluster.count >= 4 ? 12 : cluster.count >= 2 ? 11.5 : 11;

    const totalDisplay = cluster.hasAnySpaces
      ? cluster.totalSpaces >= 1000
        ? `${(cluster.totalSpaces / 1000).toFixed(1)}k`
        : String(cluster.totalSpaces)
      : "—";

    const subText = `${cluster.count}場`;
    const carText = cluster.hasCar ? cluster.totalCar.toLocaleString("en-US") : "—";
    const motoText = cluster.hasMoto ? cluster.totalMoto.toLocaleString("en-US") : "—";

    el.innerHTML = `
      <div class="cp-cluster-inner">
        <div class="cp-cluster-tooltip">
          <strong>${escapeHtml(cluster.areaLabel)}</strong>${
            cluster.count > 1 ? `（${cluster.count} 個停車場）` : ""
          }<br/>
          🚗 私家車：${carText} ｜ 🛵 電單車：${motoText}
        </div>
        <div class="cp-cluster-circle ${cluster.status}" style="width:${size}px;height:${size}px;">
          <span class="cp-cluster-total" style="font-size:${fontSize}px;">${escapeHtml(totalDisplay)}</span>
          <span class="cp-cluster-sub">${escapeHtml(subText)}</span>
        </div>
      </div>
    `;

    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (cluster.count === 1) {
        selectCarpark(cluster.items[0].id, { flyTo: true, scrollRow: true });
        return;
      }

      const bounds = cluster.items.reduce(
        (b, cp) => b.extend([cp.lng, cp.lat]),
        new maplibregl.LngLatBounds(
          [cluster.items[0].lng, cluster.items[0].lat],
          [cluster.items[0].lng, cluster.items[0].lat]
        )
      );

      // Fit cluster bounds, ensuring we zoom in noticeably toward detailed view
      const currentZoom = state.map.getZoom();
      if (currentZoom >= 13.2) {
        state.map.flyTo({
          center: [cluster.lng, cluster.lat],
          zoom: Math.max(DETAIL_ZOOM_THRESHOLD + 0.5, currentZoom + 1.4),
          duration: 750,
        });
      } else {
        state.map.fitBounds(bounds, {
          padding: 70,
          maxZoom: 15.2,
          duration: 750,
        });
      }
    });

    const marker = new maplibregl.Marker({ element: el, anchor: "center" })
      .setLngLat([cluster.lng, cluster.lat])
      .addTo(state.map);

    state.clusterMarkers.push(marker);
  });
}

function syncMapMarkers() {
  if (!state.map) return;

  const validCarparks = state.filtered.filter((cp) => cp.lat && cp.lng);
  const zoom = state.map.getZoom();
  const useClusterMode = zoom < DETAIL_ZOOM_THRESHOLD && validCarparks.length > 3;

  updateLegendMode(useClusterMode);

  if (useClusterMode) {
    renderClusterMarkers(validCarparks, zoom);
    return;
  }

  // Detailed mode: show dual Car + Moto markers
  clearClusterMarkers();
  const visibleIds = new Set();

  validCarparks.forEach((cp) => {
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

function selectCarpark(
  id,
  { flyTo = true, scrollRow = false, switchFromList = false, openPopup = true } = {}
) {
  const cp = state.carparks.find((item) => item.id === id);
  if (!cp) return;

  state.selectedId = id;

  // If user clicked "定位" while in list-only mode, switch view so map is visible
  if (switchFromList && state.viewMode === "list") {
    const targetView = state.isMobile ? "map" : "split";
    setViewMode(targetView);
  }

  // Highlight table row (never scroll page on mobile unless explicitly in desktop split list)
  const allowRowScroll = scrollRow && !state.isMobile && state.viewMode !== "map";
  document.querySelectorAll("#carparkTableBody tr").forEach((tr) => {
    const match = tr.dataset.id === id;
    tr.classList.toggle("selected", match);
    if (match && allowRowScroll) {
      tr.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  // Highlight marker
  state.markersById.forEach((rec, markerId) => {
    rec.el.classList.toggle("is-selected", markerId === id);
  });

  // Only manipulate map camera/popup when map panel is actually visible
  const mapIsVisible = state.viewMode !== "list";
  if (state.map && cp.lat && cp.lng && mapIsVisible) {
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

    if (openPopup) {
      // CRITICAL: focusAfterOpen: false prevents browser from auto-scrolling page down to the map popup
      const popup = new maplibregl.Popup({
        offset: 36,
        closeButton: true,
        closeOnClick: false,
        focusAfterOpen: false,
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

/* ==================== User Geolocation ==================== */
function setLocateButtonsState({ locating = false, active = false }) {
  ["toolbarLocateBtn", "mapLocateBtn"].forEach((btnId) => {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.classList.toggle("locating", locating);
    btn.classList.toggle("active", active);
    const label = btn.querySelector("span");
    if (label) {
      if (locating) label.textContent = "定位中…";
      else if (active) label.textContent = "已定位";
      else label.textContent = "我的位置";
    }
  });
}

function frameUserAndTopRecommended() {
  if (!state.map || !state.userLocation) return;
  const { lat, lng } = state.userLocation;
  state.map.resize();
  const top1 = state.topRecommended[0];
  if (top1 && top1.distanceMeters !== null && top1.distanceMeters <= 5000) {
    const bounds = new maplibregl.LngLatBounds([lng, lat], [lng, lat]).extend([
      top1.lng,
      top1.lat,
    ]);
    state.map.fitBounds(bounds, {
      padding: { top: 80, bottom: 80, left: 60, right: 60 },
      maxZoom: 15.6,
      duration: 850,
    });
    selectCarpark(top1.id, {
      flyTo: false,
      scrollRow: !state.isMobile,
      openPopup: true,
    });
  } else {
    state.map.flyTo({
      center: [lng, lat],
      zoom: 15.2,
      duration: 850,
      essential: true,
    });
  }
}

function updateUserLocation(lat, lng, accuracy, shouldFly = false) {
  const savedScrollY = window.scrollY;
  state.userLocation = { lat, lng, accuracy };

  // Recompute distances for all car parks
  state.carparks.forEach((cp) => {
    cp.distanceMeters =
      cp.lat && cp.lng ? haversineMeters(lat, lng, cp.lat, cp.lng) : null;
  });

  // Update or create pulsing blue user location marker on OpenFreeMap
  if (state.map) {
    if (!state.userMarker) {
      const el = document.createElement("div");
      el.className = "user-location-marker";
      el.title = "您的目前位置";
      el.innerHTML = `<div class="user-location-inner"><span class="user-location-pulse"></span><span class="user-location-dot"></span></div>`;
      state.userMarker = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat([lng, lat])
        .setPopup(
          new maplibregl.Popup({
            offset: 14,
            closeButton: false,
            focusAfterOpen: false,
          }).setHTML(
            `<div style="padding:8px 10px;font-size:0.8rem;font-weight:600;color:#1d4ed8;">📍 您的目前位置</div>`
          )
        )
        .addTo(state.map);
    } else {
      state.userMarker.setLngLat([lng, lat]);
    }
  }

  applyFiltersAndRender(false);

  if (shouldFly && state.map) {
    const mapIsVisible = state.viewMode !== "list";
    if (mapIsVisible) {
      state.pendingMapUserFrame = false;
      frameUserAndTopRecommended();
    } else {
      // Map is currently hidden (e.g. mobile List view): do NOT jump or scroll to map; remember to frame when user opens Map tab
      state.pendingMapUserFrame = true;
      if (state.topRecommended[0]) {
        state.selectedId = state.topRecommended[0].id;
        renderTable();
      }
    }
  }

  // Ensure mobile browser scroll position is never yanked when geolocation updates
  if (state.isMobile && state.viewMode === "list") {
    window.scrollTo({ top: savedScrollY, behavior: "instant" });
  }
}

function requestUserLocation({ switchToDistanceSort = true } = {}) {
  if (!("geolocation" in navigator)) {
    showGeoToast("您的瀏覽器不支援地理定位功能。", 4500);
    return;
  }

  setLocateButtonsState({ locating: true, active: Boolean(state.userLocation) });
  showGeoToast("正在取得您的目前位置…", 0);

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      setLocateButtonsState({ locating: false, active: true });

      if (switchToDistanceSort) {
        state.sortBy = "distance_asc";
        const sortSelect = document.getElementById("sortSelect");
        if (sortSelect) sortSelect.value = "distance_asc";
      }

      updateUserLocation(latitude, longitude, accuracy, true);
      const top1 = state.topRecommended[0];
      const recMsg = top1
        ? `首選推薦：${top1.name}（距離 ${formatDistance(top1.distanceMeters)}）`
        : "列表已按距離排序";
      showGeoToast(`已定位您的位置！${recMsg}`, 5000);

      // Start live watch if not already watching (only re-render when user moves >= 15m to avoid GPS jitter interrupts on mobile)
      if (state.geoWatchId === null) {
        state.geoWatchId = navigator.geolocation.watchPosition(
          (watchPos) => {
            const newLat = watchPos.coords.latitude;
            const newLng = watchPos.coords.longitude;
            if (state.userLocation) {
              const movedMeters = haversineMeters(
                state.userLocation.lat,
                state.userLocation.lng,
                newLat,
                newLng
              );
              if (movedMeters < 15) return;
            }
            updateUserLocation(newLat, newLng, watchPos.coords.accuracy, false);
          },
          () => {},
          { enableHighAccuracy: true, maximumAge: 15000, timeout: 15000 }
        );
      }
    },
    (err) => {
      setLocateButtonsState({ locating: false, active: Boolean(state.userLocation) });
      let msg = "無法取得您的位置，請確認已開啟定位權限。";
      if (err.code === err.PERMISSION_DENIED) {
        msg = "定位權限已被拒絕，請於瀏覽器設定允許存取位置資訊。";
      } else if (err.code === err.POSITION_UNAVAILABLE) {
        msg = "目前無法偵測您的位置資訊，請稍後再試。";
      } else if (err.code === err.TIMEOUT) {
        msg = "定位逾時，請確認訊號良好後再試。";
      }
      showGeoToast(msg, 5000);
    },
    {
      enableHighAccuracy: true,
      timeout: 12000,
      maximumAge: 10000,
    }
  );
}

/* ==================== View Mode & UI Events ==================== */
function setViewMode(mode) {
  // On mobile devices, redirect "split" requests to "list" so mobile always uses optimized single-panel tabs
  const effectiveMode = state.isMobile && mode === "split" ? "list" : mode;
  state.viewMode = effectiveMode;
  const workspace = document.getElementById("workspace");
  workspace.className = `workspace mode-${effectiveMode}`;

  document.querySelectorAll(".view-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === effectiveMode);
  });

  if (state.map && effectiveMode !== "list") {
    setTimeout(() => {
      state.map.resize();
      syncMapMarkers();
      if (state.pendingMapUserFrame && state.userLocation) {
        state.pendingMapUserFrame = false;
        frameUserAndTopRecommended();
      }
    }, 60);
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
    if (state.sortBy === "distance_asc" && !state.userLocation) {
      requestUserLocation({ switchToDistanceSort: true });
      return;
    }
    applyFiltersAndRender(false);
  });

  // User geolocation buttons (toolbar + map overlay)
  document.getElementById("toolbarLocateBtn").addEventListener("click", () => {
    requestUserLocation({ switchToDistanceSort: true });
  });

  document.getElementById("mapLocateBtn").addEventListener("click", () => {
    requestUserLocation({ switchToDistanceSort: true });
  });

  // Nearest Recommended Car Parks controls
  document.querySelectorAll(".rec-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".rec-mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.recMode = btn.dataset.recMode;
      if (state.recMode === "car" && state.availFilter === "moto_avail") {
        // Keep recommendation strip synchronized smoothly
      }
      applyFiltersAndRender(false);
      if (state.topRecommended[0]) {
        selectCarpark(state.topRecommended[0].id, { flyTo: true, scrollRow: true });
      }
    });
  });

  document.getElementById("recCollapseBtn").addEventListener("click", (e) => {
    state.recCollapsed = !state.recCollapsed;
    const grid = document.getElementById("recCardsGrid");
    if (grid) grid.hidden = state.recCollapsed;
    e.currentTarget.textContent = state.recCollapsed ? "展開" : "收起";
    if (state.map) setTimeout(() => state.map.resize(), 60);
  });

  document.getElementById("recCardsGrid").addEventListener("click", (e) => {
    if (e.target.closest(".rec-nav-link")) return;
    const card = e.target.closest(".rec-card[data-rec-id]");
    if (card && card.dataset.recId) {
      selectCarpark(card.dataset.recId, {
        flyTo: true,
        scrollRow: true,
        switchFromList: true,
      });
    }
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
  applyDeviceDetection(true);
  bindEvents();
  initMap();

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => applyDeviceDetection(false), 120);
  });
  window.addEventListener("orientationchange", () => {
    setTimeout(() => applyDeviceDetection(false), 150);
  });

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
