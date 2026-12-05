import { subscribeToQueues, normalizeQueues } from "/firebase.js";
import { initThemeToggle } from "/theme.js";

const CONFIG = window.__CAMPUS_CONFIG__ || {
  campusCenter: { name: "Campus Center", lat: 16.4632, lng: 80.5064 },
  campusRadiusMeters: 5000,
  locations: {
    library: { id: "library", name: "Central Library", shortName: "Library" },
    cafeteria: { id: "cafeteria", name: "Cafeteria", shortName: "Cafeteria" },
    admin: { id: "admin", name: "Admin Office", shortName: "Admin" },
  },
};

const LOCATION_IDS = ["library", "cafeteria", "admin"];

const CAMPUS_ORIGIN = {
  latitude: CONFIG.campusCenter.lat,
  longitude: CONFIG.campusCenter.lng,
};

let originMode = "auto"; // "auto" | "campus"
let gpsOrigin = null;
let effectiveOrigin = { ...CAMPUS_ORIGIN };
let latestQueues = normalizeQueues({});
let latestRecommendations = {};
let selectedLocationId = null;
let recommendationRun = 0;
let watchId = null;

const byId = (id) => document.getElementById(id);

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function formatMinutes(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "—";
  }
  const num = Number(value);
  if (num < 0.5) return "0 min";
  const rounded = num >= 10 ? Math.round(num) : Math.round(num * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} min`;
}

function formatDistance(meters) {
  if (meters === null || meters === undefined || Number.isNaN(Number(meters))) {
    return "";
  }
  const m = Math.round(Number(meters));
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`;
}

function formatDepartureTime(leaveInMinutes) {
  if (!Number.isFinite(leaveInMinutes) || leaveInMinutes <= 1) {
    return "Leave immediately for minimal wait";
  }
  const target = new Date(Date.now() + Math.round(leaveInMinutes) * 60 * 1000);
  const formatted = target.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return `Suggested departure at ${formatted}`;
}

function formatSourceLabel(data) {
  const dist = formatDistance(data.distanceMeters);
  const distPrefix = dist ? `${dist} · ` : "";

  if (data.source === "google_routes") {
    return `${distPrefix}Google Routes walking estimate`;
  }
  if (data.source === "gps_estimate") {
    return `${distPrefix}Estimated from your live GPS`;
  }
  if (data.offCampus) {
    return `${distPrefix}Estimated from Campus Center (off-campus)`;
  }
  return `${distPrefix}Estimated from Campus Center`;
}

function setLiveStatus(status) {
  const textEl = byId("live-status");
  const dotEl = byId("live-dot");
  if (textEl) textEl.textContent = status.label || "Live sync active";
  if (dotEl) {
    dotEl.dataset.state = status.connected ? "connected" : "reconnecting";
  }
}

function setLocationStatus(text) {
  const el = byId("location-status");
  if (el) el.textContent = text;
}

function updateOriginToggleUi() {
  const btn = byId("origin-toggle");
  if (!btn) return;
  const usingGps = originMode === "auto" && gpsOrigin !== null;
  btn.textContent = usingGps ? "Use Campus Center" : "Use my GPS";
  btn.setAttribute("aria-pressed", String(usingGps));
}

function updateSummaryBanner() {
  const summaryEl = byId("dashboard-summary");
  const updatedEl = byId("last-updated");

  const recs = LOCATION_IDS.map((id) => latestRecommendations[id]).filter(Boolean);
  if (summaryEl && recs.length > 0) {
    const readySpots = recs.filter((r) => r.action === "LEAVE_NOW");
    if (readySpots.length === LOCATION_IDS.length) {
      summaryEl.textContent = "All three campus spots are clear to walk to right now.";
    } else if (readySpots.length === 1) {
      summaryEl.textContent = `${readySpots[0].locationName} is ready now; check wait timers for the other spots.`;
    } else if (readySpots.length > 1) {
      const names = readySpots.map((r) => r.locationName).join(" and ");
      summaryEl.textContent = `${names} are ready for immediate departure.`;
    } else {
      const soonest = [...recs].sort((a, b) => a.leaveInMinutes - b.leaveInMinutes)[0];
      summaryEl.textContent = `All queues are busy. Shortest delay is ${soonest.locationName} (${Math.round(soonest.leaveInMinutes)} min).`;
    }
  }

  if (updatedEl) {
    const now = new Date().toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    updatedEl.textContent = `Updated ${now}`;
  }
}

function renderImmediateQueue(locationId, queue) {
  const count = Number(queue?.count ?? 0);
  const avgServiceSeconds = Number(queue?.avgServiceSeconds ?? 60);
  const queueWaitMinutes = (count * avgServiceSeconds) / 60;

  const countEl = byId(`${locationId}-count`);
  const queueEl = byId(`${locationId}-queue`);
  if (countEl) countEl.textContent = String(count);
  if (queueEl) queueEl.textContent = formatMinutes(queueWaitMinutes);
}

function renderRecommendation(locationId, data) {
  const card = document.querySelector(`.queue-card[data-location-id="${locationId}"]`);
  const countEl = byId(`${locationId}-count`);
  const walkEl = byId(`${locationId}-walk`);
  const queueEl = byId(`${locationId}-queue`);
  const headlineEl = byId(`${locationId}-headline`);
  const copyEl = byId(`${locationId}-departure`);
  const sourceEl = byId(`${locationId}-source`);
  const badgeEl = byId(`${locationId}-badge`);

  const queue = latestQueues[locationId];
  if (countEl && queue) countEl.textContent = String(queue.count);
  if (walkEl) walkEl.textContent = formatMinutes(data.walkMinutes);
  if (queueEl) queueEl.textContent = formatMinutes(data.queueWaitMinutes);

  const isGo = data.action === "LEAVE_NOW";
  const isHeavy = !isGo && data.crowdLevel === "high";
  const stateTone = isGo ? "go" : isHeavy ? "busy" : "wait";

  if (card) {
    card.dataset.state = stateTone;
  }

  if (headlineEl) {
    headlineEl.textContent = isGo
      ? "Leave now"
      : `Wait ${Math.round(data.leaveInMinutes)} min, then leave`;
  }

  if (copyEl) {
    copyEl.textContent = formatDepartureTime(data.leaveInMinutes);
  }

  if (sourceEl) {
    sourceEl.textContent = formatSourceLabel(data);
  }

  if (badgeEl) {
    if (data.crowdLevel === "low") {
      badgeEl.textContent = "Low queue";
      badgeEl.dataset.tone = "go";
    } else if (data.crowdLevel === "moderate") {
      badgeEl.textContent = "Moderate";
      badgeEl.dataset.tone = "wait";
    } else {
      badgeEl.textContent = "Busy";
      badgeEl.dataset.tone = "busy";
    }
  }
}

function renderRecommendationError(locationId) {
  const card = document.querySelector(`.queue-card[data-location-id="${locationId}"]`);
  if (card) card.dataset.state = "neutral";

  const walkEl = byId(`${locationId}-walk`);
  const headlineEl = byId(`${locationId}-headline`);
  const copyEl = byId(`${locationId}-departure`);
  const sourceEl = byId(`${locationId}-source`);

  if (walkEl) walkEl.textContent = "—";
  if (headlineEl) headlineEl.textContent = "Route check unavailable";
  if (copyEl) copyEl.textContent = "Live queue count is still updating automatically.";
  if (sourceEl) sourceEl.textContent = "Retrying on next queue update";
}

async function fetchRecommendation(locationId, queue, runId) {
  try {
    const response = await fetch("/api/recommend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        latitude: effectiveOrigin.latitude,
        longitude: effectiveOrigin.longitude,
        originMode: originMode === "campus" || !gpsOrigin ? "campus" : "gps",
        locationId,
        count: Number(queue.count ?? 0),
        avgServiceSeconds: Number(queue.avgServiceSeconds ?? 60),
      }),
    });

    if (!response.ok) {
      throw new Error(`Recommendation failed: ${response.status}`);
    }

    const data = await response.json();
    if (runId !== recommendationRun) return;

    latestRecommendations[locationId] = data;
    renderRecommendation(locationId, data);
  } catch (error) {
    console.error(`Recommendation error for ${locationId}:`, error);
    if (runId === recommendationRun) {
      renderRecommendationError(locationId);
    }
  }
}

async function refreshRecommendations() {
  const runId = ++recommendationRun;

  await Promise.all(
    LOCATION_IDS.map((locationId) => {
      const queue = latestQueues[locationId];
      if (!queue) return Promise.resolve();
      return fetchRecommendation(locationId, queue, runId);
    })
  );

  if (runId !== recommendationRun) return;

  updateSummaryBanner();
  window.CampusMap?.updateData({
    queues: latestQueues,
    recommendations: latestRecommendations,
  });
}

function applyOrigin(origin, { isLiveGps, statusText, mapLabel }) {
  effectiveOrigin = {
    latitude: origin.latitude,
    longitude: origin.longitude,
  };
  setLocationStatus(statusText);
  updateOriginToggleUi();

  window.CampusMap?.setOrigin({
    lat: effectiveOrigin.latitude,
    lng: effectiveOrigin.longitude,
    isLiveGps,
    label: mapLabel,
  });

  refreshRecommendations();
}

function handleGpsFix(position, { force = false } = {}) {
  const lat = position.coords.latitude;
  const lng = position.coords.longitude;

  if (!force && gpsOrigin) {
    const movedMeters = haversineMeters(
      gpsOrigin.latitude,
      gpsOrigin.longitude,
      lat,
      lng
    );
    if (movedMeters < 20) return;
  }

  gpsOrigin = { latitude: lat, longitude: lng };
  const distanceToCampus = haversineMeters(
    lat,
    lng,
    CAMPUS_ORIGIN.latitude,
    CAMPUS_ORIGIN.longitude
  );

  if (originMode === "campus") {
    updateOriginToggleUi();
    return;
  }

  if (distanceToCampus > (CONFIG.campusRadiusMeters || 5000)) {
    applyOrigin(CAMPUS_ORIGIN, {
      isLiveGps: false,
      statusText: "Off-campus · Using Campus Center",
      mapLabel: "Campus Center",
    });
  } else {
    applyOrigin(gpsOrigin, {
      isLiveGps: true,
      statusText: "Live GPS active",
      mapLabel: "You are here",
    });
  }
}

function startGeolocation() {
  if (!("geolocation" in navigator)) {
    setLocationStatus("Campus Center origin");
    updateOriginToggleUi();
    return;
  }

  setLocationStatus("Locating on campus…");

  watchId = navigator.geolocation.watchPosition(
    handleGpsFix,
    () => {
      gpsOrigin = null;
      applyOrigin(CAMPUS_ORIGIN, {
        isLiveGps: false,
        statusText: "Campus Center origin",
        mapLabel: "Campus Center",
      });
    },
    {
      enableHighAccuracy: true,
      timeout: 7000,
      maximumAge: 15000,
    }
  );
}

function setSelectedCard(locationId) {
  selectedLocationId = locationId;

  document.querySelectorAll(".queue-card").forEach((card) => {
    const id = card.dataset.locationId;
    card.classList.toggle("is-selected", id === locationId);
  });

  document.querySelectorAll("[data-map-focus]").forEach((btn) => {
    const target = btn.dataset.mapFocus || null;
    const isActive =
      (target === "all" && !locationId) || (target !== "all" && target === locationId);
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
}

function wireInteractions() {
  // Card click & "Show route on map" buttons
  document.querySelectorAll(".queue-card").forEach((card) => {
    const id = card.dataset.locationId;
    const routeBtn = card.querySelector("[data-route-btn]");

    const focusCard = () => {
      const next = selectedLocationId === id ? null : id;
      setSelectedCard(next);
      window.CampusMap?.focus(next);
      if (next) {
        document.getElementById("map-section")?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      }
    };

    routeBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      focusCard();
    });

    card.addEventListener("click", focusCard);
  });

  // Map filter bar buttons
  document.querySelectorAll("[data-map-focus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.mapFocus;
      if (target === "all") {
        setSelectedCard(null);
        window.CampusMap?.focus(null);
      } else {
        setSelectedCard(target);
        window.CampusMap?.focus(target);
      }
    });
  });

  // Origin mode toggle (GPS vs Campus Center)
  const originToggle = byId("origin-toggle");
  originToggle?.addEventListener("click", () => {
    if (originMode === "auto" && gpsOrigin) {
      originMode = "campus";
      applyOrigin(CAMPUS_ORIGIN, {
        isLiveGps: false,
        statusText: "Campus Center origin",
        mapLabel: "Campus Center",
      });
    } else {
      originMode = "auto";
      if (gpsOrigin) {
        handleGpsFix({ coords: gpsOrigin }, { force: true });
      } else {
        if (watchId !== null && "geolocation" in navigator) {
          navigator.geolocation.clearWatch(watchId);
        }
        startGeolocation();
      }
    }
  });
}

function start() {
  initThemeToggle();
  wireInteractions();

  const hasGoogleKey = Boolean(document.body.dataset.googleMapsKey === "true");
  window.CampusMap?.init({
    hasGoogleMapsKey: hasGoogleKey,
    onSelect: (id) => {
      setSelectedCard(id);
    },
  });

  // Subscribe to queues immediately without waiting for GPS timeout.
  subscribeToQueues(
    (queues) => {
      latestQueues = normalizeQueues(queues);

      for (const locationId of LOCATION_IDS) {
        renderImmediateQueue(locationId, latestQueues[locationId]);
      }

      refreshRecommendations();
    },
    (status) => {
      setLiveStatus(status);
    }
  );

  // Resolve GPS in parallel.
  startGeolocation();
}

start();
