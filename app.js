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
  markerOffsetsById: new Map(), // id -> [ox, oy]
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
  calcCarparkId: null,
  calcVehicle: "car", // "car" | "moto"
  detailCarparkId: null,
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
    if (state.activePopup) {
      state.activePopup.remove();
      state.activePopup = null;
    }
    // On mobile, avoid stacked split view (which causes page scroll-jank & map scroll-trapping); default cleanly to list view
    if (isInitial || state.viewMode === "split") {
      state.autoSwitchedFromSplit = true;
      setViewMode("list");
    }
  } else {
    closeMobileParkBar(false);
    if (!isInitial && prevIsMobile && !isMobile && state.autoSwitchedFromSplit) {
      // Restore original desktop split layout if window resized back to desktop
      state.autoSwitchedFromSplit = false;
      setViewMode("split");
    }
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

/* ==================== Coordinate Conversion (WGS-84 -> GCJ-02 for Amap / 高德地圖) ==================== */
function transformGcjLat(x, y) {
  let ret =
    -100.0 +
    2.0 * x +
    3.0 * y +
    0.2 * y * y +
    0.1 * x * y +
    0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformGcjLng(x, y) {
  let ret =
    300.0 +
    x +
    2.0 * y +
    0.1 * x * x +
    0.1 * x * y +
    0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
  return ret;
}

function wgs84ToGcj02(wgsLat, wgsLng) {
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  let dLat = transformGcjLat(wgsLng - 105.0, wgsLat - 35.0);
  let dLng = transformGcjLng(wgsLng - 105.0, wgsLat - 35.0);
  const radLat = (wgsLat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180.0) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return {
    lat: Number((wgsLat + dLat).toFixed(6)),
    lng: Number((wgsLng + dLng).toFixed(6)),
  };
}

function buildGoogleMapsNavUrl(cp) {
  if (!cp || !cp.lat || !cp.lng) return "#";
  return `https://www.google.com/maps/dir/?api=1&destination=${cp.lat},${cp.lng}&travelmode=driving`;
}

function buildAmapNavUrl(cp) {
  if (!cp || !cp.lat || !cp.lng) return "#";
  const dest = wgs84ToGcj02(cp.lat, cp.lng);
  const destName = encodeURIComponent(cp.name || "停車場");

  // Mobile: use uri.amap.com/navigation with callnative=1 so Amap App launches directly if installed
  if (state.isMobile) {
    let fromParam = "";
    if (state.userLocation) {
      const orig = wgs84ToGcj02(state.userLocation.lat, state.userLocation.lng);
      fromParam = `from=${orig.lng},${orig.lat},${encodeURIComponent("我的位置")}&`;
    }
    return `https://uri.amap.com/navigation?${fromParam}to=${dest.lng},${dest.lat},${destName}&mode=car&policy=1&src=fablab_msc_carpark&coordinate=gaode&callnative=1`;
  }

  // Desktop PC: use www.amap.com/dir (works cleanly whether or not user origin is enabled)
  if (state.userLocation) {
    const orig = wgs84ToGcj02(state.userLocation.lat, state.userLocation.lng);
    return `https://www.amap.com/dir?from[lnglat]=${orig.lng},${orig.lat}&from[name]=${encodeURIComponent(
      "我的位置"
    )}&to[lnglat]=${dest.lng},${dest.lat}&to[name]=${destName}&type=car&policy=1`;
  }
  return `https://www.amap.com/dir?to[lnglat]=${dest.lng},${dest.lat}&to[name]=${destName}&type=car&policy=1`;
}

function openNavChoiceModal(carparkId) {
  const cp = state.carparks.find((c) => c.id === carparkId);
  if (!cp || !cp.lat || !cp.lng) return;

  const modal = document.getElementById("navChoiceModal");
  const titleEl = document.getElementById("navModalTitle");
  const googleLink = document.getElementById("navGoogleLink");
  const amapLink = document.getElementById("navAmapLink");
  if (!modal || !googleLink || !amapLink) return;

  if (titleEl) titleEl.textContent = `導航前往：${cp.name}`;
  googleLink.href = buildGoogleMapsNavUrl(cp);
  amapLink.href = buildAmapNavUrl(cp);

  modal.hidden = false;
}

function closeNavChoiceModal() {
  const modal = document.getElementById("navChoiceModal");
  if (modal) modal.hidden = true;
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
      remarkPriceC: (node.getAttribute("remark_price_C") || "").trim(),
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
      remarkPrice: detail.remarkPriceC || "",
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
            <button
              type="button"
              class="rec-nav-link"
              data-open-nav-id="${escapeHtml(cp.id)}"
              title="選擇 Google Maps 或高德地圖路線導航"
            >
              導航 ↗
            </button>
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

  map.on("click", () => {
    if (state.isMobile) closeMobileParkBar(true);
  });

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
    syncMapMarkers();
  });

  state.map = map;
}

function buildPersistentVacancyHtml(cp) {
  if (!cp) return "";
  return `
    <div class="pv-box ${cp.car.status}">
      <span class="pv-label">${CAR_ICON_SVG} 私家車</span>
      <span class="pv-right">
        <span class="pv-num">${escapeHtml(cp.car.display)}</span>
        <span class="pv-status">${escapeHtml(cp.car.statusText)}</span>
      </span>
    </div>
    <div class="pv-box ${cp.moto.status}">
      <span class="pv-label">${MOTO_ICON_SVG} 電單車</span>
      <span class="pv-right">
        <span class="pv-num">${escapeHtml(cp.moto.display)}</span>
        <span class="pv-status">${escapeHtml(cp.moto.statusText)}</span>
      </span>
    </div>
  `;
}

function renderMobileParkBar(cp) {
  const bar = document.getElementById("mobileParkBar");
  const mapPanel = document.getElementById("mapPanel");
  if (!bar || !cp) return;

  document.getElementById("mpbTitle").textContent = cp.name;
  const zoneEl = document.getElementById("mpbZone");
  zoneEl.textContent = cp.zone;
  zoneEl.className = `zone-tag ${getZoneClass(cp.zone)}`;

  const distEl = document.getElementById("mpbDistance");
  if (cp.distanceMeters !== null) {
    distEl.textContent = `📍 ${formatDistance(cp.distanceMeters)}`;
    distEl.hidden = false;
  } else {
    distEl.hidden = true;
  }

  // Co-located sibling pills (within 45m)
  const siblingsEl = document.getElementById("mpbSiblings");
  const siblings =
    cp.lat && cp.lng
      ? state.carparks.filter(
          (other) =>
            other.lat &&
            other.lng &&
            haversineMeters(cp.lat, cp.lng, other.lat, other.lng) <= 45
        )
      : [];

  if (siblings.length > 1) {
    siblingsEl.hidden = false;
    siblingsEl.innerHTML =
      `<span class="popup-siblings-label" style="white-space:nowrap;">同址切換：</span>` +
      siblings
        .map(
          (s) =>
            `<button type="button" class="popup-sibling-btn ${
              s.id === cp.id ? "active" : ""
            }" style="white-space:nowrap;" data-mpb-select-id="${escapeHtml(s.id)}">${escapeHtml(
              s.name
            )}</button>`
        )
        .join("");
  } else {
    siblingsEl.hidden = true;
    siblingsEl.innerHTML = "";
  }

  document.getElementById("mpbVacancyBar").innerHTML = buildPersistentVacancyHtml(cp);

  const carRule = parseTariffRule(cp, "car");
  const motoRule = parseTariffRule(cp, "moto");
  const calcBtn = document.getElementById("mpbOpenCalcBtn");
  calcBtn.disabled = !(carRule.supported || motoRule.supported);
  const navBtn = document.getElementById("mpbOpenNavBtn");
  if (navBtn) navBtn.disabled = !(cp.lat && cp.lng);

  bar.hidden = false;
  if (mapPanel) mapPanel.classList.add("has-open-popup");
}

function closeMobileParkBar(clearSelection = true) {
  const bar = document.getElementById("mobileParkBar");
  const mapPanel = document.getElementById("mapPanel");
  if (bar) bar.hidden = true;
  if (mapPanel && !state.activePopup) {
    mapPanel.classList.remove("has-open-popup");
  }
  if (clearSelection) {
    state.selectedId = null;
    state.markersById.forEach((rec) => rec.el.classList.remove("is-selected"));
    document
      .querySelectorAll("#carparkTableBody tr.selected")
      .forEach((tr) => tr.classList.remove("selected"));
  }
}

function openParkDetailModal(carparkId) {
  const cp = state.carparks.find((c) => c.id === carparkId);
  if (!cp) return;
  state.detailCarparkId = cp.id;

  const modal = document.getElementById("parkDetailModal");
  document.getElementById("detailModalTitle").textContent = cp.name;
  document.getElementById("detailVacancyBar").innerHTML = buildPersistentVacancyHtml(cp);

  const carFeeLinesHtml = cp.carPriceLines.length
    ? cp.carPriceLines.map((l) => `<span class="popup-fee-line">${escapeHtml(l)}</span>`).join("")
    : `<span class="popup-fee-line">不設 / 無收費資料</span>`;
  const motoFeeLinesHtml = cp.motoPriceLines.length
    ? cp.motoPriceLines.map((l) => `<span class="popup-fee-line">${escapeHtml(l)}</span>`).join("")
    : `<span class="popup-fee-line">不設 / 無收費資料</span>`;

  const carRule = parseTariffRule(cp, "car");
  const motoRule = parseTariffRule(cp, "moto");
  const buildCapBadges = (rule) => {
    if (!rule || !rule.supported) return "";
    const pills = [];
    if (rule.cap24h !== null) pills.push(`24h上限 $${formatMop(rule.cap24h)}`);
    if (rule.dayCap !== null) pills.push(`日間封頂 $${formatMop(rule.dayCap)}`);
    if (rule.nightCap !== null) pills.push(`夜間封頂 $${formatMop(rule.nightCap)}`);
    return pills
      .map((p) => `<span class="popup-cap-pill">🏷️ ${escapeHtml(p)}</span>`)
      .join(" ");
  };

  const infoRows = [];
  if (cp.pName) infoRows.push(`<div><strong>葡／英文名稱：</strong>${escapeHtml(cp.pName)}</div>`);
  if (cp.distanceMeters !== null) {
    infoRows.push(
      `<div><strong>距離您的位置：</strong>約 ${escapeHtml(formatDistance(cp.distanceMeters))}</div>`
    );
  }
  if (cp.elcCnt !== null || cp.dcCnt !== null) {
    const parts = [];
    if (cp.elcCnt !== null) parts.push(`⚡ 電動車充電位：<strong>${cp.elcCnt}</strong>`);
    if (cp.dcCnt !== null) parts.push(`♿ 無障礙車位：<strong>${cp.dcCnt}</strong>`);
    infoRows.push(`<div>${parts.join(" ｜ ")}</div>`);
  }
  if (cp.location) infoRows.push(`<div><strong>位置：</strong>${escapeHtml(cp.location)}</div>`);
  if (cp.entry) infoRows.push(`<div><strong>出入口：</strong>${escapeHtml(cp.entry)}</div>`);
  if (cp.contact) {
    const telHref = cp.contact.replace(/\s+/g, "");
    infoRows.push(
      `<div><strong>聯絡電話：</strong><a href="tel:${escapeHtml(
        telHref
      )}" style="color:var(--brand-primary);text-decoration:none;font-weight:600;">${escapeHtml(
        cp.contact
      )}</a></div>`
    );
  }

  const canCalcAny = carRule.supported || motoRule.supported;
  const hasCoords = Boolean(cp.lat && cp.lng);

  document.getElementById("detailModalContent").innerHTML = `
    <div class="popup-fees-section" style="border-top:none;padding-top:0;">
      <div class="popup-fees-heading" style="display:block;">收費標準（私家車 / 電單車分開）</div>
      <div class="popup-fees-grid">
        <div class="popup-fee-box">
          <div class="popup-fee-title">${CAR_ICON_SVG} 私家車收費</div>
          ${carFeeLinesHtml}
          ${buildCapBadges(carRule)}
        </div>
        <div class="popup-fee-box">
          <div class="popup-fee-title">${MOTO_ICON_SVG} 電單車收費</div>
          ${motoFeeLinesHtml}
          ${buildCapBadges(motoRule)}
        </div>
      </div>
    </div>

    <div class="popup-details" style="display:flex;flex-direction:column;gap:6px;font-size:0.8rem;border-top:1px solid var(--border-color);padding-top:10px;">
      ${infoRows.join("")}
      <div class="popup-time">最後更新：${escapeHtml(cp.time || "實時同步")}</div>
    </div>

    <div class="detail-modal-actions">
      <button
        type="button"
        class="mpb-btn mpb-btn-calc"
        id="detailToCalcBtn"
        ${canCalcAny ? "" : "disabled"}
      >
        🧮 收費計算器
      </button>
      ${
        hasCoords
          ? `<button type="button" class="detail-nav-btn" id="detailToNavBtn">🗺️ 路線導航</button>`
          : ""
      }
    </div>
  `;

  const toCalcBtn = document.getElementById("detailToCalcBtn");
  if (toCalcBtn) {
    toCalcBtn.addEventListener("click", () => {
      closeParkDetailModal();
      openFeeCalculator(cp.id);
    });
  }
  const toNavBtn = document.getElementById("detailToNavBtn");
  if (toNavBtn) {
    toNavBtn.addEventListener("click", () => {
      openNavChoiceModal(cp.id);
    });
  }

  modal.hidden = false;
}

function closeParkDetailModal() {
  const modal = document.getElementById("parkDetailModal");
  if (modal) modal.hidden = true;
}

function syncPersistentVacancyUI() {
  // 1. Mobile docked park bar
  const mpb = document.getElementById("mobileParkBar");
  if (mpb && !mpb.hidden && state.selectedId) {
    const cp = state.carparks.find((c) => c.id === state.selectedId);
    if (cp) renderMobileParkBar(cp);
  }
  // 2. Detail modal
  const detailModal = document.getElementById("parkDetailModal");
  if (detailModal && !detailModal.hidden && state.detailCarparkId) {
    const cp = state.carparks.find((c) => c.id === state.detailCarparkId);
    if (cp) {
      document.getElementById("detailVacancyBar").innerHTML = buildPersistentVacancyHtml(cp);
    }
  }
  // 3. Fee calculator modal
  const calcModal = document.getElementById("feeCalcModal");
  if (calcModal && !calcModal.hidden && state.calcCarparkId) {
    const cp = state.carparks.find((c) => c.id === state.calcCarparkId);
    if (cp) {
      document.getElementById("calcVacancyBar").innerHTML = buildPersistentVacancyHtml(cp);
    }
  }
}

function buildPopupOffsets(ox = 0, oy = 0) {
  return {
    bottom: [ox, oy - 34],
    "bottom-left": [ox, oy - 34],
    "bottom-right": [ox, oy - 34],
    top: [ox, oy + 6],
    "top-left": [ox, oy + 6],
    "top-right": [ox, oy + 6],
    left: [ox + 60, oy - 16],
    right: [ox - 60, oy - 16],
  };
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
  const hasCoords = Boolean(cp.lat && cp.lng);

  const distanceHtml =
    cp.distanceMeters !== null
      ? `<div class="popup-distance-row">📍 距離您的位置：約 ${escapeHtml(
          formatDistance(cp.distanceMeters)
        )}</div>`
      : "";

  // Find co-located or ultra-close car parks within 45m so users can also switch in 1 tap inside the popup
  const siblings =
    cp.lat && cp.lng
      ? state.carparks.filter(
          (other) =>
            other.lat &&
            other.lng &&
            haversineMeters(cp.lat, cp.lng, other.lat, other.lng) <= 45
        )
      : [];

  const siblingsHtml =
    siblings.length > 1
      ? `<div class="popup-siblings-bar">
           <span class="popup-siblings-label">同址／相鄰車場切換（共 ${siblings.length} 個）：</span>
           <div class="popup-siblings-pills">
             ${siblings
               .map(
                 (s) =>
                   `<button type="button" class="popup-sibling-btn ${
                     s.id === cp.id ? "active" : ""
                   }" data-popup-select-id="${escapeHtml(s.id)}">${escapeHtml(s.name)}</button>`
               )
               .join("")}
           </div>
         </div>`
      : "";

  const carRule = parseTariffRule(cp, "car");
  const motoRule = parseTariffRule(cp, "moto");

  const buildCapBadges = (rule) => {
    if (!rule || !rule.supported) return "";
    const pills = [];
    if (rule.cap24h !== null) pills.push(`24h上限 $${formatMop(rule.cap24h)}`);
    if (rule.dayCap !== null) pills.push(`日間封頂 $${formatMop(rule.dayCap)}`);
    if (rule.nightCap !== null) pills.push(`夜間封頂 $${formatMop(rule.nightCap)}`);
    return pills
      .map((p) => `<span class="popup-cap-pill">🏷️ ${escapeHtml(p)}</span>`)
      .join(" ");
  };

  const canCalcAny = carRule.supported || motoRule.supported;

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

      ${siblingsHtml}
      ${distanceHtml}

      <div class="popup-spaces-grid">
        <div class="popup-space-box ${cp.car.status}">
          <span class="popup-space-label">${CAR_ICON_SVG} ${state.isMobile ? "私家車" : "私家車空位"}</span>
          <span class="popup-space-val">${escapeHtml(cp.car.display)}</span>
          <span class="popup-space-status" style="font-size:0.7rem;font-weight:600;">${escapeHtml(cp.car.statusText)}</span>
        </div>
        <div class="popup-space-box ${cp.moto.status}">
          <span class="popup-space-label">${MOTO_ICON_SVG} ${state.isMobile ? "電單車" : "電單車空位"}</span>
          <span class="popup-space-val">${escapeHtml(cp.moto.display)}</span>
          <span class="popup-space-status" style="font-size:0.7rem;font-weight:600;">${escapeHtml(cp.moto.statusText)}</span>
        </div>
      </div>

      <div class="popup-fees-section">
        <div class="popup-fees-heading">收費標準（私家車 / 電單車分開）</div>
        <div class="popup-fees-grid">
          <div class="popup-fee-box">
            <div class="popup-fee-title">${CAR_ICON_SVG} 私家車收費</div>
            ${carFeeLinesHtml}
            ${buildCapBadges(carRule)}
          </div>
          <div class="popup-fee-box">
            <div class="popup-fee-title">${MOTO_ICON_SVG} 電單車收費</div>
            ${motoFeeLinesHtml}
            ${buildCapBadges(motoRule)}
          </div>
        </div>
        ${
          canCalcAny || hasCoords
            ? `<div class="popup-actions-row">
                 ${
                   canCalcAny
                     ? `<button type="button" class="popup-calc-btn" data-open-calc-id="${escapeHtml(
                         cp.id
                       )}">🧮 計算停車費</button>`
                     : `<div></div>`
                 }
                 ${
                   hasCoords
                     ? `<button type="button" class="popup-nav-btn" data-open-nav-id="${escapeHtml(
                         cp.id
                       )}">🗺️ 路線導航</button>`
                     : ""
                 }
               </div>`
            : ""
        }
      </div>

      <details class="popup-more-details" ${state.isMobile ? "" : "open"}>
        <summary class="popup-more-summary">地址、出入口及電話</summary>
        <div class="popup-details">
          ${extraLines.join("")}
          <div class="popup-time">最後更新：${escapeHtml(cp.time || "實時同步")}</div>
        </div>
      </details>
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

function updateSpiderLines(spiderFeatures = [], anchorPointFeatures = []) {
  const map = state.map;
  if (!map || !map.isStyleLoaded()) return;

  const lineSourceId = "spider-lines-source";
  const lineLayerId = "spider-lines-layer";
  const dotSourceId = "spider-dots-source";
  const dotLayerId = "spider-dots-layer";

  const lineGeojson = { type: "FeatureCollection", features: spiderFeatures };
  const dotGeojson = { type: "FeatureCollection", features: anchorPointFeatures };

  const existingLineSrc = map.getSource(lineSourceId);
  if (existingLineSrc) {
    existingLineSrc.setData(lineGeojson);
  } else {
    map.addSource(lineSourceId, { type: "geojson", data: lineGeojson });
    map.addLayer({
      id: lineLayerId,
      type: "line",
      source: lineSourceId,
      paint: {
        "line-color": "#475569",
        "line-width": 1.8,
        "line-dasharray": [2, 2],
        "line-opacity": 0.8,
      },
    });
  }

  const existingDotSrc = map.getSource(dotSourceId);
  if (existingDotSrc) {
    existingDotSrc.setData(dotGeojson);
  } else {
    map.addSource(dotSourceId, { type: "geojson", data: dotGeojson });
    map.addLayer({
      id: dotLayerId,
      type: "circle",
      source: dotSourceId,
      paint: {
        "circle-radius": 3.5,
        "circle-color": "#0284c7",
        "circle-stroke-width": 1.5,
        "circle-stroke-color": "#ffffff",
      },
    });
  }
}

function resolveClusterCircleOverlaps(clusterNodes) {
  // Iterative 2D circle repulsion so adjacent district circles never cover each other
  const iterations = 14;
  for (let iter = 0; iter < iterations; iter++) {
    let moved = false;
    for (let i = 0; i < clusterNodes.length; i++) {
      for (let j = i + 1; j < clusterNodes.length; j++) {
        const a = clusterNodes[i];
        const b = clusterNodes[j];
        let dx = b.x + b.ox - (a.x + a.ox);
        let dy = b.y + b.oy - (a.y + a.oy);
        let dist = Math.hypot(dx, dy);
        const minDist = (a.size + b.size) / 2 + 6;

        if (dist < minDist) {
          moved = true;
          if (dist < 0.1) {
            const angle = ((j - i) * Math.PI) / 3;
            dx = Math.cos(angle);
            dy = Math.sin(angle);
            dist = 1;
          }
          const push = (minDist - dist) / 2;
          const ux = dx / dist;
          const uy = dy / dist;
          a.ox -= ux * push;
          a.oy -= uy * push;
          b.ox += ux * push;
          b.oy += uy * push;
        }
      }
    }
    if (!moved) break;
  }
}

function resolveDetailedPillOverlaps(validCarparks) {
  if (!state.map) return { offsets: new Map(), lines: [], dots: [] };

  const zoom = state.map.getZoom();
  const labelsVisible = state.alwaysShowLabels || zoom >= 14.8;
  const boxW = 116;
  const boxH = labelsVisible ? 56 : 38;

  // Sort deterministically: car parks with car/moto spaces first, then by ID
  const ordered = [...validCarparks].sort((a, b) => {
    const aHas = a.car.value !== null || a.moto.value !== null ? 1 : 0;
    const bHas = b.car.value !== null || b.moto.value !== null ? 1 : 0;
    if (bHas !== aHas) return bHas - aHas;
    return a.id.localeCompare(b.id);
  });

  // Group identical/co-located points (within 2px) to pre-seed clean vertical separation (e.g. Barra Hub)
  const nodes = ordered.map((cp) => {
    const pt = state.map.project([cp.lng, cp.lat]);
    return { cp, x: pt.x, y: pt.y, ox: 0, oy: 0 };
  });

  for (let i = 0; i < nodes.length; i++) {
    const sameGroup = [nodes[i]];
    for (let j = i + 1; j < nodes.length; j++) {
      if (
        !nodes[j]._seeded &&
        Math.hypot(nodes[j].x - nodes[i].x, nodes[j].y - nodes[i].y) < 3
      ) {
        sameGroup.push(nodes[j]);
      }
    }
    if (sameGroup.length > 1) {
      const stepY = boxH + 6;
      const startY = -((sameGroup.length - 1) * stepY) / 2;
      sameGroup.forEach((n, idx) => {
        n._seeded = true;
        n.oy = startY + idx * stepY;
      });
    }
  }

  // 2D Axis-Aligned Bounding Box (AABB) overlap repulsion pass
  const iterations = 16;
  for (let iter = 0; iter < iterations; iter++) {
    let anyOverlap = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = b.x + b.ox - (a.x + a.ox);
        const dy = b.y + b.oy - (a.y + a.oy);
        const overlapX = boxW - Math.abs(dx);
        const overlapY = boxH - Math.abs(dy);

        if (overlapX > 0 && overlapY > 0) {
          anyOverlap = true;
          // Push apart along axis with smaller penetration ratio so pills stack naturally
          if (overlapY / boxH <= overlapX / boxW) {
            const signY = dy === 0 ? (i < j ? 1 : -1) : Math.sign(dy);
            const pushY = overlapY / 2 + 1;
            a.oy -= signY * pushY;
            b.oy += signY * pushY;
          } else {
            const signX = dx === 0 ? (i < j ? 1 : -1) : Math.sign(dx);
            const pushX = overlapX / 2 + 1;
            a.ox -= signX * pushX;
            b.ox += signX * pushX;
          }
        }
      }
    }
    if (!anyOverlap) break;
  }

  const offsets = new Map();
  const lines = [];
  const dots = [];

  nodes.forEach((n) => {
    const ox = Math.round(n.ox);
    const oy = Math.round(n.oy);
    offsets.set(n.cp.id, [ox, oy]);

    if (Math.hypot(ox, oy) >= 10) {
      const displacedLngLat = state.map.unproject([n.x + ox, n.y + oy]);
      lines.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [n.cp.lng, n.cp.lat],
            [displacedLngLat.lng, displacedLngLat.lat],
          ],
        },
      });
      dots.push({
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [n.cp.lng, n.cp.lat],
        },
      });
    }
  });

  return { offsets, lines, dots };
}

function renderClusterMarkers(validCarparks, zoom) {
  hideAllDetailedMarkers();
  clearClusterMarkers();
  updateSpiderLines([], []);

  const clusters = buildAreaClusters(validCarparks, zoom);

  const clusterNodes = clusters.map((cluster) => {
    const pt = state.map.project([cluster.lng, cluster.lat]);
    const size =
      cluster.count >= 8 ? 54 : cluster.count >= 4 ? 48 : cluster.count >= 2 ? 43 : 38;
    return { cluster, x: pt.x, y: pt.y, ox: 0, oy: 0, size };
  });

  resolveClusterCircleOverlaps(clusterNodes);

  clusterNodes.forEach(({ cluster, ox, oy, size }) => {
    const el = document.createElement("div");
    el.className = "cp-cluster";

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
      .setOffset([Math.round(ox), Math.round(oy)])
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

  // Detailed mode: show dual Car + Moto markers with automatic collision spreading
  clearClusterMarkers();
  const { offsets, lines, dots } = resolveDetailedPillOverlaps(validCarparks);
  state.markerOffsetsById = offsets;
  updateSpiderLines(lines, dots);

  const visibleIds = new Set();

  validCarparks.forEach((cp) => {
    visibleIds.add(cp.id);
    const rec = createOrUpdateMarker(cp);
    const [ox, oy] = offsets.get(cp.id) || [0, 0];
    rec.marker.setOffset([ox, oy]);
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

  // Update open popup live (and its offset if zoom changed) if selected car park refreshed
  if (state.activePopup && state.selectedId) {
    const selectedCp = state.carparks.find((c) => c.id === state.selectedId);
    if (selectedCp && visibleIds.has(selectedCp.id)) {
      const [ox, oy] = offsets.get(selectedCp.id) || [0, 0];
      state.activePopup.setOffset(buildPopupOffsets(ox, oy));
      // Preserve mobile <details> open state across live 15s refresh
      const wasDetailsOpen = Boolean(
        state.activePopup.getElement()?.querySelector(".popup-more-details")?.open
      );
      state.activePopup.setHTML(buildPopupHtml(selectedCp));
      if (wasDetailsOpen) {
        const det = state.activePopup.getElement()?.querySelector(".popup-more-details");
        if (det) det.open = true;
      }
    }
  }

  syncPersistentVacancyUI();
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
    const mapPanel = document.getElementById("mapPanel");

    if (state.activePopup) {
      state.activePopup.remove();
      state.activePopup = null;
    }

    // MOBILE: Use docked bottom summary bar (never clipped by map borders!) with persistent vacancy + 2 buttons
    if (state.isMobile) {
      if (openPopup) {
        renderMobileParkBar(cp);
      }
      if (flyTo) {
        state.map.flyTo({
          center: [cp.lng, cp.lat],
          zoom: Math.max(state.map.getZoom(), 15.2),
          offset: [0, -65],
          duration: 800,
          essential: true,
        });
      } else if (openPopup) {
        const [ox, oy] = state.markerOffsetsById.get(cp.id) || [0, 0];
        state.map.easeTo({
          center: [cp.lng, cp.lat],
          offset: [-ox, -65 - oy],
          duration: 280,
          essential: true,
        });
      }
      return;
    }

    // DESKTOP: Classic rich MapLibre popup
    if (flyTo) {
      state.map.flyTo({
        center: [cp.lng, cp.lat],
        zoom: Math.max(state.map.getZoom(), 15.2),
        duration: 850,
        essential: true,
      });
    }

    if (openPopup) {
      const [ox, oy] = state.markerOffsetsById.get(cp.id) || [0, 0];
      // CRITICAL: focusAfterOpen: false prevents browser from auto-scrolling page down to the map popup
      const popup = new maplibregl.Popup({
        offset: buildPopupOffsets(ox, oy),
        closeButton: true,
        closeOnClick: false,
        focusAfterOpen: false,
        maxWidth: "330px",
      })
        .setLngLat([cp.lng, cp.lat])
        .setHTML(buildPopupHtml(cp))
        .addTo(state.map);

      if (mapPanel) mapPanel.classList.add("has-open-popup");

      popup.on("close", () => {
        if (state.activePopup === popup) {
          state.activePopup = null;
          if (mapPanel) mapPanel.classList.remove("has-open-popup");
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

/* ==================== Macau Parking Fee Calculator Engine ==================== */
function formatMop(num) {
  if (num === null || num === undefined || !Number.isFinite(num)) return "--";
  return Number.isInteger(num) ? String(num) : num.toFixed(1).replace(/\.0$/, "");
}

function toLocalDatetimeValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function formatDurationHuman(totalMinutes) {
  const mins = Math.max(0, Math.round(totalMinutes));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  const parts = [];
  if (days > 0) parts.push(`${days} 日`);
  if (hours > 0 || days > 0) parts.push(`${hours} 小時`);
  parts.push(`${remMins} 分鐘`);
  return parts.join(" ");
}

function extractVehicleScopedCapsFromRemark(remarkRaw, vehicleType) {
  const caps = { cap24h: null, dayCap: null, nightCap: null };
  if (!remarkRaw) return caps;

  const normalized = String(remarkRaw).replace(/＄/g, "$");
  const clauses = normalized.split(/##|\r?\n|。|；|;/).map((s) => s.trim()).filter(Boolean);

  let activeSection = null; // "car" | "moto" | "heavy"

  clauses.forEach((clause) => {
    if (/輕型汽車/.test(clause)) {
      activeSection = "car";
    } else if (/電單車|摩托車/.test(clause)) {
      activeSection = "moto";
    } else if (/重型客車|重型汽車|貨車/.test(clause)) {
      activeSection = "heavy";
    }

    if (activeSection !== vehicleType) return;

    // 1. Combined Day & Night cap pattern: "日間普通票及夜間普通票...上限分別為澳門元12元及澳門元6元"
    const bothMatch = clause.match(
      /日間.*夜間.*上限分別為(?:澳門[元幣]|MOP\s*\$?)\s*(\d+(?:\.\d+)?)\s*元?及(?:澳門[元幣]|MOP\s*\$?)\s*(\d+(?:\.\d+)?)/
    );
    if (bothMatch) {
      caps.dayCap = parseFloat(bothMatch[1]);
      caps.nightCap = parseFloat(bothMatch[2]);
      return;
    }

    // 2. 24-hour cap patterns
    const m24 =
      clause.match(/(?:二十四|24)\s*小時.*?(?:上限為|封頂收費|封頂)(?:澳門[元幣]|MOP\s*\$?|\$)\s*(\d+(?:\.\d+)?)/i) ||
      clause.match(/每\s*24\s*小時封頂收費\s*MOP\s*\$?\s*(\d+(?:\.\d+)?)/i);
    if (m24) {
      caps.cap24h = parseFloat(m24[1]);
    }

    // 3. Explicit Day cap in remark: "日間封頂：$12" or "日間普通票...上限為澳門元12元"
    const mDay =
      clause.match(/日間封頂[：:\s]*(?:MOP\s*)?\$?\s*(\d+(?:\.\d+)?)/i) ||
      (!/夜間/.test(clause) &&
        clause.match(/日間.*上限為(?:澳門[元幣]|MOP\s*\$?)\s*(\d+(?:\.\d+)?)/i));
    if (mDay) {
      caps.dayCap = parseFloat(mDay[1]);
    }

    // 4. Explicit Night cap in remark: "夜間封頂：$24" or "夜間普通票...上限為澳門元24元"
    const mNight =
      clause.match(/夜間封頂[：:\s]*(?:MOP\s*)?\$?\s*(\d+(?:\.\d+)?)/i) ||
      (!/日間/.test(clause) &&
        clause.match(/夜間.*上限為(?:澳門[元幣]|MOP\s*\$?)\s*(\d+(?:\.\d+)?)/i));
    if (mNight) {
      caps.nightCap = parseFloat(mNight[1]);
    }
  });

  return caps;
}

function parseTariffRule(cp, vehicleType) {
  const rawPrice = (vehicleType === "car" ? cp.carPrice : cp.motoPrice) || "";
  const remarkRaw = cp.remarkPrice || "";
  const clean = rawPrice.replace(/＄/g, "$").trim();

  if (!clean || /^[-—–\s]+$/.test(clean)) {
    return {
      supported: false,
      reason:
        vehicleType === "car"
          ? "此停車場不設私家車普通票車位或無公開收費資料"
          : "此停車場不設電單車普通票車位或無公開收費資料",
    };
  }

  const graceMinutes = /十五分鐘內離場，?免收|15分鐘內離場，?免收/.test(remarkRaw) ? 15 : 0;
  const doubleAfter8Days = /第九日起.*雙倍/.test(remarkRaw);

  // Extract caps from price string first, then supplement from vehicle-scoped remark clauses
  let cap24h = null;
  let dayCap = null;
  let nightCap = null;

  const p24 =
    clean.match(/24\s*小時封頂\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i) ||
    clean.match(/每連續\s*12-24\s*小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
  if (p24) cap24h = parseFloat(p24[1]);

  const pDayCap = clean.match(/日間封頂\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
  if (pDayCap) dayCap = parseFloat(pDayCap[1]);

  const pNightCap = clean.match(/夜間封頂\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
  if (pNightCap) nightCap = parseFloat(pNightCap[1]);

  const remarkCaps = extractVehicleScopedCapsFromRemark(remarkRaw, vehicleType);
  if (cap24h === null && remarkCaps.cap24h !== null) cap24h = remarkCaps.cap24h;
  if (dayCap === null && remarkCaps.dayCap !== null) dayCap = remarkCaps.dayCap;
  if (nightCap === null && remarkCaps.nightCap !== null) nightCap = remarkCaps.nightCap;

  // 1. IAM Market Car progressive: "(日間)首小時MOP$3，隨後每半小時MOP$5.##(夜間)MOP$4"
  const iamCarMatch = clean.match(
    /首小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?).*?隨後每半小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?).*?\(夜間\)\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/is
  );
  if (iamCarMatch) {
    return {
      supported: true,
      mode: "iam_car",
      dayFirstHour: parseFloat(iamCarMatch[1]),
      daySubHalfHour: parseFloat(iamCarMatch[2]),
      nightHour: parseFloat(iamCarMatch[3]),
      cap24h,
      dayCap,
      nightCap,
      graceMinutes,
      doubleAfter8Days,
    };
  }

  // 2. IAM Market Moto progressive: "首小時MOP$1，隨後每小時MOP$2"
  const iamMotoMatch = clean.match(
    /首小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?).*?隨後每小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/is
  );
  if (iamMotoMatch) {
    return {
      supported: true,
      mode: "first_then_hourly",
      firstHour: parseFloat(iamMotoMatch[1]),
      subHour: parseFloat(iamMotoMatch[2]),
      cap24h,
      dayCap,
      nightCap,
      graceMinutes,
      doubleAfter8Days,
    };
  }

  // 3. HKZM Bridge East: "MOP $10##每連續12-24小時MOP$120"
  if (/每連續\s*12-24\s*小時/i.test(clean)) {
    const hrMatch = clean.match(/MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
    const rate = hrMatch ? parseFloat(hrMatch[1]) : 10;
    return {
      supported: true,
      mode: "standard",
      unitMinutes: 60,
      dayRate: rate,
      nightRate: rate,
      cap24h: cap24h ?? 120,
      dayCap,
      nightCap,
      graceMinutes,
      doubleAfter8Days,
    };
  }

  // 4. Standard Half-Hourly Day / Night: "(日間)每半小時MOP$3 ... (夜間) 每半小時MOP$1.5"
  if (/每半小時/.test(clean)) {
    const dMatch = clean.match(/\(日間\)\s*每半小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
    const nMatch = clean.match(/\(夜間\)\s*每半小時\s*MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
    if (dMatch && nMatch) {
      return {
        supported: true,
        mode: "standard",
        unitMinutes: 30,
        dayRate: parseFloat(dMatch[1]),
        nightRate: parseFloat(nMatch[1]),
        cap24h,
        dayCap,
        nightCap,
        graceMinutes,
        doubleAfter8Days,
      };
    }
  }

  // 5. Standard Hourly Day / Night: "MOP$6(日間)##MOP$3(夜間)"
  const hrDayMatch =
    clean.match(/MOP\s*\$\s*(\d+(?:\.\d+)?)\s*\(日間\)/i) ||
    clean.match(/\(日間\)\s*(?:每小時\s*)?MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
  const hrNightMatch =
    clean.match(/MOP\s*\$\s*(\d+(?:\.\d+)?)\s*\(夜間\)/i) ||
    clean.match(/\(夜間\)\s*(?:每小時\s*)?MOP\s*\$\s*(\d+(?:\.\d+)?)/i);
  if (hrDayMatch && hrNightMatch) {
    return {
      supported: true,
      mode: "standard",
      unitMinutes: 60,
      dayRate: parseFloat(hrDayMatch[1]),
      nightRate: parseFloat(hrNightMatch[1]),
      cap24h,
      dayCap,
      nightCap,
      graceMinutes,
      doubleAfter8Days,
    };
  }

  // 6. Flat / single tariff: e.g. Macau Tower "MOP$30" / "MOP$5"
  const flatMatch = clean.match(/^MOP\s*\$\s*(\d+(?:\.\d+)?)$/i);
  if (flatMatch) {
    return {
      supported: true,
      mode: "flat",
      flatFee: parseFloat(flatMatch[1]),
      cap24h,
      dayCap,
      nightCap,
      graceMinutes,
      doubleAfter8Days,
    };
  }

  return {
    supported: false,
    reason: "此車場收費格式較特殊，請參考下方官方收費文字。",
  };
}

function isMacauDaytime(dateObj) {
  const h = dateObj.getHours();
  return h >= 8 && h < 20;
}

function getContinuousSessionKey(dateObj) {
  const pad = (n) => String(n).padStart(2, "0");
  const h = dateObj.getHours();
  if (h >= 8 && h < 20) {
    return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}-D`;
  }
  // Night session [20:00 .. next day 07:59] anchored to the evening date
  const anchor = new Date(dateObj.getTime());
  if (h < 8) {
    anchor.setDate(anchor.getDate() - 1);
  }
  return `${anchor.getFullYear()}-${pad(anchor.getMonth() + 1)}-${pad(anchor.getDate())}-N`;
}

function calculateParkingFee(cp, vehicleType, startDate, endDate) {
  const rule = parseTariffRule(cp, vehicleType);
  if (!rule.supported) {
    return { error: rule.reason, rule };
  }

  const startMs = startDate.getTime();
  const endMs = endDate.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { error: "請輸入有效的入場及離場日期時間。", rule };
  }
  if (endMs <= startMs) {
    return { error: "離場日期時間必須晚於入場日期時間。", rule };
  }

  const totalMinutes = (endMs - startMs) / 60000;

  // 15-minute free exit grace period
  if (rule.graceMinutes > 0 && totalMinutes <= rule.graceMinutes) {
    return {
      rule,
      totalMinutes,
      finalFee: 0,
      rawFee: 0,
      savedAmount: 0,
      dayUnits: 0,
      nightUnits: 0,
      rawDayCost: 0,
      rawNightCost: 0,
      isFreeGrace: true,
      exceeds8Days: false,
      appliedCaps: [`${rule.graceMinutes} 分鐘內離場免費`],
    };
  }

  const exceeds8Days = rule.doubleAfter8Days && totalMinutes > 8 * 24 * 60;

  // Flat rate car park (e.g. Macau Tower)
  if (rule.mode === "flat") {
    return {
      rule,
      totalMinutes,
      finalFee: rule.flatFee,
      rawFee: rule.flatFee,
      savedAmount: 0,
      dayUnits: 0,
      nightUnits: 0,
      rawDayCost: 0,
      rawNightCost: 0,
      isFlat: true,
      exceeds8Days,
      appliedCaps: [],
    };
  }

  // IAM Market Moto: 1st hour $1, subsequent hours $2
  if (rule.mode === "first_then_hourly") {
    const totalHours = Math.ceil(totalMinutes / 60);
    const fee =
      totalHours <= 1 ? rule.firstHour : rule.firstHour + (totalHours - 1) * rule.subHour;
    return {
      rule,
      totalMinutes,
      finalFee: fee,
      rawFee: fee,
      savedAmount: 0,
      dayUnits: totalHours,
      nightUnits: 0,
      rawDayCost: fee,
      rawNightCost: 0,
      isProgressive: true,
      exceeds8Days,
      appliedCaps: [],
    };
  }

  // IAM Market Car: Daytime entry 1st hour $3, subsequent daytime 30m $5; Nighttime 60m $4
  if (rule.mode === "iam_car") {
    let cursor = startMs;
    let rawDayCost = 0;
    let rawNightCost = 0;
    let dayUnits = 0;
    let nightUnits = 0;
    let usedDayFirstHour = false;

    while (cursor < endMs) {
      const d = new Date(cursor);
      if (isMacauDaytime(d)) {
        if (!usedDayFirstHour && cursor === startMs) {
          usedDayFirstHour = true;
          rawDayCost += rule.dayFirstHour;
          dayUnits += 1;
          cursor += 60 * 60000;
        } else {
          rawDayCost += rule.daySubHalfHour;
          dayUnits += 1;
          cursor += 30 * 60000;
        }
      } else {
        rawNightCost += rule.nightHour;
        nightUnits += 1;
        cursor += 60 * 60000;
      }
    }
    const fee = rawDayCost + rawNightCost;
    return {
      rule,
      totalMinutes,
      finalFee: fee,
      rawFee: fee,
      savedAmount: 0,
      dayUnits,
      nightUnits,
      rawDayCost,
      rawNightCost,
      isProgressive: true,
      exceeds8Days,
      appliedCaps: [],
    };
  }

  // Standard Day/Night Half-Hourly (30m) or Hourly (60m) with Day/Night/24h Caps
  const stepMs = rule.unitMinutes * 60000;
  const cycle24Ms = 24 * 3600 * 1000;

  let dayUnits = 0;
  let nightUnits = 0;
  let rawDayCost = 0;
  let rawNightCost = 0;

  const sessionAccrued = new Map(); // sessionKey -> accrued after period cap
  const cycleTotals = new Map(); // cycle24Idx -> accrued after period cap

  let hitDayCap = false;
  let hitNightCap = false;
  let hit24hCap = false;

  for (let t = startMs; t < endMs; t += stepMs) {
    const d = new Date(t);
    const isDay = isMacauDaytime(d);
    const rate = isDay ? rule.dayRate : rule.nightRate;

    if (isDay) {
      dayUnits++;
      rawDayCost += rate;
    } else {
      nightUnits++;
      rawNightCost += rate;
    }

    const sKey = getContinuousSessionKey(d);
    const prevSession = sessionAccrued.get(sKey) || 0;
    const periodCap = isDay ? rule.dayCap : rule.nightCap;

    let effectiveCost = rate;
    if (periodCap !== null) {
      if (prevSession + rate > periodCap) {
        effectiveCost = Math.max(0, periodCap - prevSession);
        if (isDay) hitDayCap = true;
        else hitNightCap = true;
      }
    }
    sessionAccrued.set(sKey, prevSession + effectiveCost);

    const cycleIdx = Math.floor((t - startMs) / cycle24Ms);
    cycleTotals.set(cycleIdx, (cycleTotals.get(cycleIdx) || 0) + effectiveCost);
  }

  const rawFee = rawDayCost + rawNightCost;
  let finalFee = 0;

  cycleTotals.forEach((cycleCost) => {
    if (rule.cap24h !== null && cycleCost > rule.cap24h) {
      finalFee += rule.cap24h;
      hit24hCap = true;
    } else {
      finalFee += cycleCost;
    }
  });

  const savedAmount = Math.max(0, rawFee - finalFee);
  const appliedCaps = [];
  if (hit24hCap) appliedCaps.push(`每連續 24 小時上限 MOP$${formatMop(rule.cap24h)}`);
  if (hitDayCap) appliedCaps.push(`連續日間封頂 MOP$${formatMop(rule.dayCap)}`);
  if (hitNightCap) appliedCaps.push(`連續夜間封頂 MOP$${formatMop(rule.nightCap)}`);

  return {
    rule,
    totalMinutes,
    finalFee,
    rawFee,
    savedAmount,
    dayUnits,
    nightUnits,
    rawDayCost,
    rawNightCost,
    exceeds8Days,
    appliedCaps,
  };
}

function openFeeCalculator(carparkId) {
  const cp = state.carparks.find((c) => c.id === carparkId);
  if (!cp) return;

  state.calcCarparkId = cp.id;

  const carRule = parseTariffRule(cp, "car");
  const motoRule = parseTariffRule(cp, "moto");

  // Pick a supported vehicle type by default
  if (state.calcVehicle === "car" && !carRule.supported && motoRule.supported) {
    state.calcVehicle = "moto";
  } else if (state.calcVehicle === "moto" && !motoRule.supported && carRule.supported) {
    state.calcVehicle = "car";
  }

  const modal = document.getElementById("feeCalcModal");
  const titleEl = document.getElementById("calcModalTitle");
  const carBtn = document.getElementById("calcVehCarBtn");
  const motoBtn = document.getElementById("calcVehMotoBtn");
  const startInput = document.getElementById("calcStartInput");
  const endInput = document.getElementById("calcEndInput");

  if (titleEl) titleEl.textContent = cp.name;
  const calcVacancyEl = document.getElementById("calcVacancyBar");
  if (calcVacancyEl) calcVacancyEl.innerHTML = buildPersistentVacancyHtml(cp);

  carBtn.disabled = !carRule.supported;
  motoBtn.disabled = !motoRule.supported;
  carBtn.classList.toggle("active", state.calcVehicle === "car");
  motoBtn.classList.toggle("active", state.calcVehicle === "moto");

  // Initialize default entry = now, exit = now + 3 hours if empty or invalid
  if (!startInput.value || !endInput.value) {
    const now = new Date();
    now.setSeconds(0, 0);
    const later = new Date(now.getTime() + 3 * 3600 * 1000);
    startInput.value = toLocalDatetimeValue(now);
    endInput.value = toLocalDatetimeValue(later);
  }

  modal.hidden = false;
  updateFeeCalculatorUI();
}

function closeFeeCalculator() {
  const modal = document.getElementById("feeCalcModal");
  if (modal) modal.hidden = true;
}

function renderCalcRuleTags(cp, rule) {
  const container = document.getElementById("calcRuleTags");
  if (!container) return;

  if (!rule.supported) {
    container.innerHTML = `<span class="calc-rule-tag">${escapeHtml(rule.reason)}</span>`;
    return;
  }

  const tags = [];
  if (rule.mode === "standard") {
    const unitLabel = rule.unitMinutes === 30 ? "半小時" : "小時";
    tags.push(
      `<span class="calc-rule-tag">☀️ 日間(08-20) MOP$${formatMop(rule.dayRate)} / ${unitLabel}</span>`
    );
    tags.push(
      `<span class="calc-rule-tag">🌙 夜間(20-08) MOP$${formatMop(rule.nightRate)} / ${unitLabel}</span>`
    );
  } else if (rule.mode === "iam_car") {
    tags.push(
      `<span class="calc-rule-tag">☀️ 日間首小時 $${formatMop(
        rule.dayFirstHour
      )}，隨後 $${formatMop(rule.daySubHalfHour)}/半小時</span>`
    );
    tags.push(
      `<span class="calc-rule-tag">🌙 夜間 $${formatMop(rule.nightHour)}/小時</span>`
    );
  } else if (rule.mode === "first_then_hourly") {
    tags.push(
      `<span class="calc-rule-tag">首小時 MOP$${formatMop(
        rule.firstHour
      )}，隨後 MOP$${formatMop(rule.subHour)}/小時</span>`
    );
  } else if (rule.mode === "flat") {
    tags.push(`<span class="calc-rule-tag">固定收費 MOP$${formatMop(rule.flatFee)}</span>`);
  }

  if (rule.cap24h !== null) {
    tags.push(
      `<span class="calc-rule-tag is-cap">🏷️ 每連續24小時上限 MOP$${formatMop(rule.cap24h)}</span>`
    );
  }
  if (rule.dayCap !== null) {
    tags.push(
      `<span class="calc-rule-tag is-cap">☀️ 日間封頂 MOP$${formatMop(rule.dayCap)}</span>`
    );
  }
  if (rule.nightCap !== null) {
    tags.push(
      `<span class="calc-rule-tag is-cap">🌙 夜間封頂 MOP$${formatMop(rule.nightCap)}</span>`
    );
  }
  if (rule.graceMinutes > 0) {
    tags.push(`<span class="calc-rule-tag is-cap">⏱️ ${rule.graceMinutes}分鐘內離場免費</span>`);
  }

  container.innerHTML = tags.join("");
}

function updateFeeCalculatorUI() {
  const cp = state.carparks.find((c) => c.id === state.calcCarparkId);
  const resultCard = document.getElementById("calcResultCard");
  if (!cp || !resultCard) return;

  const rule = parseTariffRule(cp, state.calcVehicle);
  renderCalcRuleTags(cp, rule);

  const startVal = document.getElementById("calcStartInput").value;
  const endVal = document.getElementById("calcEndInput").value;
  const startDate = startVal ? new Date(startVal) : new Date(NaN);
  const endDate = endVal ? new Date(endVal) : new Date(NaN);

  const res = calculateParkingFee(cp, state.calcVehicle, startDate, endDate);
  if (res.error) {
    resultCard.innerHTML = `<div class="calc-warning-note">${escapeHtml(res.error)}</div>`;
    return;
  }

  const unitLabel = rule.unitMinutes === 30 ? "個半小時" : "個小時";
  const savedBanner =
    res.savedAmount > 0
      ? `<div class="calc-cap-saved">
           🎉 已觸發封頂上限（${escapeHtml(res.appliedCaps.join("、"))}），較未封頂原價 MOP$ ${formatMop(
          res.rawFee
        )} 節省 <strong>MOP$ ${formatMop(res.savedAmount)}</strong>！
         </div>`
      : res.isFreeGrace
      ? `<div class="calc-cap-saved">🎉 符合 ${rule.graceMinutes} 分鐘內離場免收泊車費優惠！</div>`
      : "";

  let breakdownRows = `
    <div class="calc-bd-row">
      <span>總泊車時長</span>
      <strong>${escapeHtml(formatDurationHuman(res.totalMinutes))}</strong>
    </div>
  `;

  if (rule.mode === "standard") {
    breakdownRows += `
      <div class="calc-bd-row">
        <span>☀️ 日間計費（08:00–20:00，共 ${res.dayUnits} ${unitLabel}）</span>
        <strong>MOP$ ${formatMop(res.rawDayCost)}</strong>
      </div>
      <div class="calc-bd-row">
        <span>🌙 夜間計費（20:00–08:00，共 ${res.nightUnits} ${unitLabel}）</span>
        <strong>MOP$ ${formatMop(res.rawNightCost)}</strong>
      </div>
    `;
    if (res.savedAmount > 0) {
      breakdownRows += `
        <div class="calc-bd-row" style="color:#047857;font-weight:700;">
          <span>🏷️ 收費上限折減</span>
          <strong style="color:#047857;">- MOP$ ${formatMop(res.savedAmount)}</strong>
        </div>
      `;
    }
  } else if (res.isProgressive) {
    breakdownRows += `
      <div class="calc-bd-row">
        <span>階梯式累計費用</span>
        <strong>MOP$ ${formatMop(res.finalFee)}</strong>
      </div>
    `;
  }

  const warning8Days = res.exceeds8Days
    ? `<div class="calc-warning-note">⚠️ 注意：此車場規定連續泊車超過 8 日後（第 9 日起），每計費單位將收取雙倍泊車費用。</div>`
    : "";

  resultCard.innerHTML = `
    <div class="calc-total-row">
      <span class="calc-total-label">推算應付停車費</span>
      <span class="calc-total-amount">MOP$ ${formatMop(res.finalFee)}</span>
    </div>
    ${savedBanner}
    <div class="calc-breakdown">
      ${breakdownRows}
    </div>
    ${warning8Days}
    <div class="calc-disclaimer">
      ＊按交通事務局公開之普通票及封頂規則（不足一計費單位按一單位計）推算，實際金額以停車場收費系統為準。
    </div>
  `;
}

/* ==================== On-Street Parking Meter Dataset (data.gov.mo) ==================== */
async function loadMeterStats() {
  const periodEl = document.getElementById("meterPeriodText");
  const bodyEl = document.getElementById("meterStatsBody");
  if (!bodyEl) return;

  try {
    const res = await fetch("data/meter_stats.json", { cache: "no-cache" });
    if (!res.ok) throw new Error("Failed to load meter_stats.json");
    const data = await res.json();

    if (periodEl) {
      periodEl.innerHTML = `最新統計期：<strong>${escapeHtml(
        data.period
      )}</strong> · <a href="https://data.gov.mo/Detail?id=${escapeHtml(
        data.datasetId
      )}" target="_blank" rel="noopener noreferrer" style="color:var(--brand-primary);text-decoration:none;">data.gov.mo 資料集 ↗</a>`;
    }

    const byItem = new Map();
    (data.records || []).forEach((r) => {
      if (!byItem.has(r.item)) {
        byItem.set(r.item, { total: 0, subs: [] });
      }
      const g = byItem.get(r.item);
      if (r.subitem === r.item || r.subitem.endsWith("總數")) {
        g.total = r.amount;
      } else if (r.amount > 0) {
        g.subs.push(r);
      }
    });

    const icons = {
      輕型汽車咪錶位總數: "🚗 輕型汽車咪錶位",
      電單車咪錶位總數: "🛵 電單車咪錶位",
      重型汽車咪錶位總數: "🚌 重型汽車咪錶位",
    };

    const html = Array.from(byItem.entries())
      .map(([itemKey, group]) => {
        const title = icons[itemKey] || itemKey;
        const subsHtml = group.subs
          .map((s) => {
            const shortLabel = s.subitem
              .replace("咪錶位", "")
              .replace("輕型汽車", "");
            return `<div class="meter-subrow"><span>${escapeHtml(
              shortLabel
            )}</span><strong>${s.amount.toLocaleString("en-US")}</strong></div>`;
          })
          .join("");

        return `
          <div class="meter-group-box">
            <div class="meter-group-top">
              <span>${escapeHtml(title)}</span>
              <span class="meter-group-total">共 ${group.total.toLocaleString("en-US")} 位</span>
            </div>
            ${subsHtml ? `<div class="meter-subrows">${subsHtml}</div>` : ""}
          </div>
        `;
      })
      .join("");

    bodyEl.innerHTML = html;
  } catch {
    bodyEl.textContent = "暫無法載入公共道路咪錶統計資料。";
  }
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
    const navBtn = e.target.closest("[data-open-nav-id]");
    if (navBtn && navBtn.dataset.openNavId) {
      e.stopPropagation();
      openNavChoiceModal(navBtn.dataset.openNavId);
      return;
    }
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
      if (state.alwaysShowLabels || state.map.getZoom() >= 14.8) {
        mapContainer.classList.add("show-all-labels");
      } else {
        mapContainer.classList.remove("show-all-labels");
      }
      syncMapMarkers();
    }
  });

  // Delegated click for co-located car park sibling tabs, Fee Calculator & Navigation trigger inside MapLibre popup
  document.getElementById("map").addEventListener("click", (e) => {
    const navBtn = e.target.closest("[data-open-nav-id]");
    if (navBtn && navBtn.dataset.openNavId) {
      e.stopPropagation();
      openNavChoiceModal(navBtn.dataset.openNavId);
      return;
    }

    const calcBtn = e.target.closest("[data-open-calc-id]");
    if (calcBtn && calcBtn.dataset.openCalcId) {
      e.stopPropagation();
      openFeeCalculator(calcBtn.dataset.openCalcId);
      return;
    }

    const siblingBtn = e.target.closest("[data-popup-select-id]");
    if (siblingBtn && siblingBtn.dataset.popupSelectId) {
      e.stopPropagation();
      selectCarpark(siblingBtn.dataset.popupSelectId, {
        flyTo: false,
        scrollRow: !state.isMobile,
        openPopup: true,
      });
    }
  });

  // Navigation App Chooser Modal events
  const navModal = document.getElementById("navChoiceModal");
  document.getElementById("navCloseBtn").addEventListener("click", closeNavChoiceModal);
  navModal.addEventListener("click", (e) => {
    if (e.target === navModal) closeNavChoiceModal();
  });
  ["navGoogleLink", "navAmapLink"].forEach((linkId) => {
    document.getElementById(linkId).addEventListener("click", () => {
      setTimeout(closeNavChoiceModal, 150);
    });
  });

  // Parking Fee Calculator Modal events
  const feeModal = document.getElementById("feeCalcModal");
  document.getElementById("calcCloseBtn").addEventListener("click", closeFeeCalculator);
  feeModal.addEventListener("click", (e) => {
    if (e.target === feeModal) closeFeeCalculator();
  });

  // Car Park Detail Modal events
  const detailModal = document.getElementById("parkDetailModal");
  document.getElementById("detailCloseBtn").addEventListener("click", closeParkDetailModal);
  detailModal.addEventListener("click", (e) => {
    if (e.target === detailModal) closeParkDetailModal();
  });

  // Mobile Docked Park Bar events (Choice between Fee Calculator & Car Park Details)
  document.getElementById("mpbCloseBtn").addEventListener("click", () => {
    closeMobileParkBar(true);
  });
  document.getElementById("mpbOpenCalcBtn").addEventListener("click", () => {
    if (state.selectedId) openFeeCalculator(state.selectedId);
  });
  document.getElementById("mpbOpenDetailBtn").addEventListener("click", () => {
    if (state.selectedId) openParkDetailModal(state.selectedId);
  });
  document.getElementById("mpbOpenNavBtn").addEventListener("click", () => {
    if (state.selectedId) openNavChoiceModal(state.selectedId);
  });
  document.getElementById("mpbSiblings").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mpb-select-id]");
    if (btn && btn.dataset.mpbSelectId) {
      selectCarpark(btn.dataset.mpbSelectId, {
        flyTo: false,
        scrollRow: false,
        openPopup: true,
      });
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!feeModal.hidden) closeFeeCalculator();
      if (!detailModal.hidden) closeParkDetailModal();
      if (!navModal.hidden) closeNavChoiceModal();
    }
  });

  document.querySelectorAll("[data-calc-veh]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      state.calcVehicle = btn.dataset.calcVeh;
      document.querySelectorAll("[data-calc-veh]").forEach((b) => {
        b.classList.toggle("active", b.dataset.calcVeh === state.calcVehicle);
      });
      updateFeeCalculatorUI();
    });
  });

  document.getElementById("calcStartInput").addEventListener("input", updateFeeCalculatorUI);
  document.getElementById("calcEndInput").addEventListener("input", updateFeeCalculatorUI);

  document.querySelectorAll(".calc-preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const startInput = document.getElementById("calcStartInput");
      const endInput = document.getElementById("calcEndInput");
      let start = startInput.value ? new Date(startInput.value) : new Date();
      if (!Number.isFinite(start.getTime())) start = new Date();
      start.setSeconds(0, 0);

      const preset = chip.dataset.preset;
      let end;
      if (preset === "overnight") {
        // Set 20:00 today -> 08:00 next morning
        start.setHours(20, 0, 0, 0);
        end = new Date(start.getTime() + 12 * 3600 * 1000);
      } else {
        const hoursMap = { "1h": 1, "3h": 3, "6h": 6, "24h": 24, "48h": 48 };
        const hrs = hoursMap[preset] || 3;
        end = new Date(start.getTime() + hrs * 3600 * 1000);
      }

      startInput.value = toLocalDatetimeValue(start);
      endInput.value = toLocalDatetimeValue(end);
      updateFeeCalculatorUI();
    });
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

  // On-Street Parking Meter Dataset card toggle
  const meterBtn = document.getElementById("meterStatsBtn");
  const meterCard = document.getElementById("meterStatsCard");
  const meterClose = document.getElementById("meterCloseBtn");
  if (meterBtn && meterCard) {
    meterBtn.addEventListener("click", () => {
      const nextHidden = !meterCard.hidden;
      meterCard.hidden = nextHidden;
      meterBtn.classList.toggle("active", !nextHidden);
    });
  }
  if (meterClose && meterCard && meterBtn) {
    meterClose.addEventListener("click", () => {
      meterCard.hidden = true;
      meterBtn.classList.remove("active");
    });
  }
}

/* ==================== Bootstrap ==================== */
async function init() {
  applyDeviceDetection(true);
  bindEvents();
  initMap();
  loadMeterStats();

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
