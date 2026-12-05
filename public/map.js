(function () {
  const CONFIG = window.__CAMPUS_CONFIG__ || {
    campusCenter: { name: "Campus Center", lat: 16.4632, lng: 80.5064 },
    locations: {
      library: {
        id: "library",
        name: "Central Library",
        shortName: "Library",
        code: "LIB",
        lat: 16.46182954128046,
        lng: 80.50574007336999,
      },
      cafeteria: {
        id: "cafeteria",
        name: "Cafeteria",
        shortName: "Cafeteria",
        code: "CAF",
        lat: 16.465005386580685,
        lng: 80.50748244678864,
      },
      admin: {
        id: "admin",
        name: "Admin Office",
        shortName: "Admin",
        code: "ADM",
        lat: 16.46471098168453,
        lng: 80.5077337311542,
      },
    },
  };

  const LOCATION_IDS = ["library", "cafeteria", "admin"];

  const TILE_URLS = {
    light: "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
    dark: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
  };

  const GOOGLE_DARK_STYLES = [
    { elementType: "geometry", stylers: [{ color: "#121c2b" }] },
    { elementType: "labels.text.stroke", stylers: [{ color: "#121c2b" }] },
    { elementType: "labels.text.fill", stylers: [{ color: "#8ba0bb" }] },
    { featureType: "road", elementType: "geometry", stylers: [{ color: "#1f2e43" }] },
    { featureType: "road", elementType: "geometry.stroke", stylers: [{ color: "#152030" }] },
    { featureType: "water", elementType: "geometry", stylers: [{ color: "#0b1420" }] },
    { featureType: "poi.park", elementType: "geometry", stylers: [{ color: "#142622" }] },
  ];

  const state = {
    engine: null, // "google" | "leaflet" | "svg"
    theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
    userOrigin: {
      lat: CONFIG.campusCenter.lat,
      lng: CONFIG.campusCenter.lng,
      isLiveGps: false,
      label: "Campus Center",
    },
    selectedId: null,
    recommendations: {},
    queues: {},
    onSelectCallback: null,
    googleMap: null,
    googleMarkers: {},
    googleUserMarker: null,
    googleRouteLine: null,
    googleInfoWindow: null,
    leafletMap: null,
    leafletTiles: null,
    leafletMarkers: {},
    leafletUserMarker: null,
    leafletRouteLine: null,
    svgContainer: null,
  };

  function setMapStatus(text, tone = "neutral") {
    const el = document.getElementById("map-status");
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
  }

  function getStatusInfo(locationId) {
    const rec = state.recommendations[locationId];
    const queue = state.queues[locationId];
    const count = queue ? queue.count : null;

    if (!rec) {
      return {
        tone: "neutral",
        badge: count !== null ? `${count} waiting` : "Loading",
        detail: "Calculating walking route…",
      };
    }

    if (rec.action === "LEAVE_NOW") {
      return {
        tone: "go",
        badge: "Leave now",
        detail: `${count ?? 0} waiting · ~${Math.round(rec.walkMinutes)} min walk`,
      };
    }

    const waitMins = Math.round(rec.leaveInMinutes);
    return {
      tone: rec.crowdLevel === "high" ? "busy" : "wait",
      badge: `Wait ${waitMins}m`,
      detail: `${count ?? 0} waiting · ~${Math.round(rec.queueWaitMinutes)} min queue`,
    };
  }

  function getToneColor(tone) {
    if (tone === "go") return state.theme === "dark" ? "#34d399" : "#047857";
    if (tone === "busy") return state.theme === "dark" ? "#fb7185" : "#be123c";
    if (tone === "wait") return state.theme === "dark" ? "#fbbf24" : "#b45309";
    return state.theme === "dark" ? "#60a5fa" : "#1d4ed8";
  }

  function buildLeafletPinHtml(locationId) {
    const loc = CONFIG.locations[locationId];
    const info = getStatusInfo(locationId);
    const isSelected = state.selectedId === locationId;
    return `
      <div class="map-pin map-pin--${info.tone} ${isSelected ? "is-selected" : ""}">
        <span class="map-pin-dot"></span>
        <span class="map-pin-name">${loc.shortName}</span>
        <span class="map-pin-badge">${info.badge}</span>
      </div>
    `;
  }

  function buildUserPinHtml() {
    return `
      <div class="map-user-pin" title="${state.userOrigin.label}">
        <span class="map-user-pulse"></span>
        <span class="map-user-core"></span>
      </div>
    `;
  }

  function getAllLatLngs() {
    const pts = [[state.userOrigin.lat, state.userOrigin.lng]];
    for (const id of LOCATION_IDS) {
      const loc = CONFIG.locations[id];
      if (loc) pts.push([loc.lat, loc.lng]);
    }
    return pts;
  }

  /* ── LEAFLET ENGINE ───────────────────────────────────────────────────── */

  function initLeaflet() {
    const container = document.getElementById("campus-map");
    if (!container || typeof window.L === "undefined") {
      return false;
    }

    container.innerHTML = "";
    state.engine = "leaflet";

    const map = window.L.map(container, {
      center: [CONFIG.campusCenter.lat, CONFIG.campusCenter.lng],
      zoom: 16,
      zoomControl: true,
      scrollWheelZoom: false,
      attributionControl: true,
    });

    state.leafletMap = map;
    applyLeafletTiles();

    state.leafletUserMarker = window.L.marker(
      [state.userOrigin.lat, state.userOrigin.lng],
      {
        icon: window.L.divIcon({
          className: "map-user-icon-wrapper",
          html: buildUserPinHtml(),
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        }),
        zIndexOffset: 500,
      }
    )
      .addTo(map)
      .bindTooltip(state.userOrigin.label, { direction: "top", offset: [0, -10] });

    for (const id of LOCATION_IDS) {
      const loc = CONFIG.locations[id];
      const marker = window.L.marker([loc.lat, loc.lng], {
        icon: window.L.divIcon({
          className: "map-pin-wrapper",
          html: buildLeafletPinHtml(id),
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        }),
        zIndexOffset: 300,
      }).addTo(map);

      marker.on("click", () => selectDestination(id, true));
      state.leafletMarkers[id] = marker;
    }

    fitCampusBounds();
    setMapStatus(state.userOrigin.isLiveGps ? "Live GPS" : "Campus view", "live");
    return true;
  }

  function applyLeafletTiles() {
    if (!state.leafletMap) return;
    if (state.leafletTiles) {
      state.leafletMap.removeLayer(state.leafletTiles);
    }
    const url = state.theme === "dark" ? TILE_URLS.dark : TILE_URLS.light;
    state.leafletTiles = window.L.tileLayer(url, {
      maxZoom: 19,
      subdomains: "abcd",
      attribution: "&copy; OpenStreetMap &copy; CARTO",
    }).addTo(state.leafletMap);
  }

  function syncLeaflet() {
    if (!state.leafletMap) return;

    if (state.leafletUserMarker) {
      state.leafletUserMarker.setLatLng([state.userOrigin.lat, state.userOrigin.lng]);
      state.leafletUserMarker.setTooltipContent(state.userOrigin.label);
    }

    for (const id of LOCATION_IDS) {
      const marker = state.leafletMarkers[id];
      if (!marker) continue;
      marker.setIcon(
        window.L.divIcon({
          className: "map-pin-wrapper",
          html: buildLeafletPinHtml(id),
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        })
      );
      marker.setZIndexOffset(state.selectedId === id ? 700 : 300);
    }

    if (state.leafletRouteLine) {
      state.leafletMap.removeLayer(state.leafletRouteLine);
      state.leafletRouteLine = null;
    }

    if (state.selectedId && CONFIG.locations[state.selectedId]) {
      const dest = CONFIG.locations[state.selectedId];
      const info = getStatusInfo(state.selectedId);
      const color = getToneColor(info.tone);

      state.leafletRouteLine = window.L.polyline(
        [
          [state.userOrigin.lat, state.userOrigin.lng],
          [dest.lat, dest.lng],
        ],
        {
          color,
          weight: 4,
          opacity: 0.9,
          dashArray: "8 8",
        }
      ).addTo(state.leafletMap);
    }
  }

  /* ── GOOGLE MAPS ENGINE (optional when GOOGLE_MAPS_BROWSER_KEY is set) ── */

  function initGoogleMaps() {
    const container = document.getElementById("campus-map");
    if (!container || !window.google?.maps) return false;

    container.innerHTML = "";
    state.engine = "google";

    const map = new window.google.maps.Map(container, {
      center: { lat: CONFIG.campusCenter.lat, lng: CONFIG.campusCenter.lng },
      zoom: 16,
      streetViewControl: false,
      mapTypeControl: false,
      fullscreenControl: false,
      styles: state.theme === "dark" ? GOOGLE_DARK_STYLES : [],
    });

    state.googleMap = map;
    state.googleInfoWindow = new window.google.maps.InfoWindow();

    state.googleUserMarker = new window.google.maps.Marker({
      position: { lat: state.userOrigin.lat, lng: state.userOrigin.lng },
      map,
      title: state.userOrigin.label,
      icon: {
        path: window.google.maps.SymbolPath.CIRCLE,
        scale: 8,
        fillColor: "#1d4ed8",
        fillOpacity: 1,
        strokeColor: "#ffffff",
        strokeWeight: 3,
      },
    });

    for (const id of LOCATION_IDS) {
      const loc = CONFIG.locations[id];
      const marker = new window.google.maps.Marker({
        position: { lat: loc.lat, lng: loc.lng },
        map,
        title: loc.name,
      });

      marker.addListener("click", () => {
        selectDestination(id, true);
        const info = getStatusInfo(id);
        state.googleInfoWindow.setContent(
          `<div style="font-family:sans-serif;color:#101828;padding:2px 4px;">
            <strong>${loc.name}</strong><br/>
            <span>${info.badge} — ${info.detail}</span>
          </div>`
        );
        state.googleInfoWindow.open(map, marker);
      });

      state.googleMarkers[id] = marker;
    }

    syncGoogleMaps();
    fitCampusBounds();
    setMapStatus(state.userOrigin.isLiveGps ? "Live GPS" : "Google Map", "live");
    return true;
  }

  function syncGoogleMaps() {
    if (!state.googleMap || !window.google?.maps) return;

    state.googleMap.setOptions({
      styles: state.theme === "dark" ? GOOGLE_DARK_STYLES : [],
    });

    if (state.googleUserMarker) {
      state.googleUserMarker.setPosition({
        lat: state.userOrigin.lat,
        lng: state.userOrigin.lng,
      });
      state.googleUserMarker.setTitle(state.userOrigin.label);
    }

    for (const id of LOCATION_IDS) {
      const marker = state.googleMarkers[id];
      if (!marker) continue;
      const info = getStatusInfo(id);
      marker.setIcon({
        path: window.google.maps.SymbolPath.CIRCLE,
        scale: state.selectedId === id ? 11 : 9,
        fillColor: getToneColor(info.tone),
        fillOpacity: 1,
        strokeColor: "#ffffff",
        strokeWeight: 2.5,
      });
    }

    if (state.googleRouteLine) {
      state.googleRouteLine.setMap(null);
      state.googleRouteLine = null;
    }

    if (state.selectedId && CONFIG.locations[state.selectedId]) {
      const dest = CONFIG.locations[state.selectedId];
      const info = getStatusInfo(state.selectedId);
      state.googleRouteLine = new window.google.maps.Polyline({
        path: [
          { lat: state.userOrigin.lat, lng: state.userOrigin.lng },
          { lat: dest.lat, lng: dest.lng },
        ],
        geodesic: true,
        strokeColor: getToneColor(info.tone),
        strokeOpacity: 0.9,
        strokeWeight: 4,
        map: state.googleMap,
      });
    }
  }

  /* ── BUILT-IN INTERACTIVE SVG SCHEMATIC FALLBACK (offline-safe) ──────── */

  function initSvgFallback() {
    const container = document.getElementById("campus-map");
    if (!container) return;
    state.engine = "svg";
    state.svgContainer = container;
    renderSvgMap();
    setMapStatus("Campus schematic", "live");
  }

  function renderSvgMap() {
    if (!state.svgContainer) return;

    const points = getAllLatLngs();
    const lats = points.map((p) => p[0]);
    const lngs = points.map((p) => p[1]);
    const minLat = Math.min(...lats) - 0.0008;
    const maxLat = Math.max(...lats) + 0.0008;
    const minLng = Math.min(...lngs) - 0.0012;
    const maxLng = Math.max(...lngs) + 0.0012;

    const width = 800;
    const height = 360;
    const padX = 95;
    const padY = 58;

    const project = (lat, lng) => {
      const x = padX + ((lng - minLng) / (maxLng - minLng || 1)) * (width - padX * 2);
      const y = height - padY - ((lat - minLat) / (maxLat - minLat || 1)) * (height - padY * 2);
      return { x: Math.round(x), y: Math.round(y) };
    };

    const userPt = project(state.userOrigin.lat, state.userOrigin.lng);
    const destPts = {};
    for (const id of LOCATION_IDS) {
      const loc = CONFIG.locations[id];
      destPts[id] = project(loc.lat, loc.lng);
    }

    const selectedDest = state.selectedId ? destPts[state.selectedId] : null;
    const routeColor = state.selectedId
      ? getToneColor(getStatusInfo(state.selectedId).tone)
      : "var(--accent)";

    const buildingNodes = LOCATION_IDS.map((id) => {
      const loc = CONFIG.locations[id];
      const pt = destPts[id];
      const info = getStatusInfo(id);
      const color = getToneColor(info.tone);
      const active = state.selectedId === id;
      return `
        <g class="svg-map-node ${active ? "is-selected" : ""}" data-map-location="${id}" tabindex="0" role="button" aria-label="${loc.name}: ${info.badge}">
          <circle cx="${pt.x}" cy="${pt.y}" r="${active ? 18 : 14}" fill="${color}" fill-opacity="0.18" />
          <circle cx="${pt.x}" cy="${pt.y}" r="${active ? 9 : 7}" fill="${color}" stroke="var(--surface)" stroke-width="2.5" />
          <rect x="${pt.x - 68}" y="${pt.y - 44}" width="136" height="28" rx="8" fill="var(--surface)" stroke="${active ? color : "var(--border)"}" stroke-width="${active ? 1.8 : 1}" />
          <text x="${pt.x}" y="${pt.y - 26}" text-anchor="middle" fill="var(--text)" font-size="12" font-weight="600">${loc.shortName} · ${info.badge}</text>
        </g>
      `;
    }).join("");

    state.svgContainer.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" class="svg-campus-map" role="img" aria-label="Interactive campus map">
        <defs>
          <pattern id="campusGrid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M 40 0 L 0 0 0 40" fill="none" stroke="var(--border)" stroke-width="0.6" stroke-opacity="0.55" />
          </pattern>
        </defs>
        <rect width="${width}" height="${height}" fill="var(--surface-subtle)" />
        <rect width="${width}" height="${height}" fill="url(#campusGrid)" />
        ${LOCATION_IDS.map((id) => {
          const pt = destPts[id];
          return `<line x1="${userPt.x}" y1="${userPt.y}" x2="${pt.x}" y2="${pt.y}" stroke="var(--border)" stroke-width="1.5" stroke-dasharray="4 6" />`;
        }).join("")}
        ${
          selectedDest
            ? `<line x1="${userPt.x}" y1="${userPt.y}" x2="${selectedDest.x}" y2="${selectedDest.y}" stroke="${routeColor}" stroke-width="3.5" stroke-dasharray="8 6" stroke-linecap="round" />`
            : ""
        }
        <g>
          <circle cx="${userPt.x}" cy="${userPt.y}" r="16" fill="var(--accent)" fill-opacity="0.18" />
          <circle cx="${userPt.x}" cy="${userPt.y}" r="7" fill="var(--accent)" stroke="var(--surface)" stroke-width="2.5" />
          <text x="${userPt.x}" y="${userPt.y + 24}" text-anchor="middle" fill="var(--text-muted)" font-size="11.5" font-weight="600">${state.userOrigin.label}</text>
        </g>
        ${buildingNodes}
      </svg>
    `;

    state.svgContainer.querySelectorAll("[data-map-location]").forEach((node) => {
      const id = node.getAttribute("data-map-location");
      node.addEventListener("click", () => selectDestination(id, true));
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectDestination(id, true);
        }
      });
    });
  }

  /* ── SHARED CONTROLLER API ────────────────────────────────────────────── */

  function fitCampusBounds() {
    if (state.engine === "leaflet" && state.leafletMap) {
      const bounds = window.L.latLngBounds(getAllLatLngs());
      state.leafletMap.fitBounds(bounds, { padding: [46, 46], maxZoom: 17 });
    } else if (state.engine === "google" && state.googleMap && window.google?.maps) {
      const bounds = new window.google.maps.LatLngBounds();
      for (const [lat, lng] of getAllLatLngs()) {
        bounds.extend({ lat, lng });
      }
      state.googleMap.fitBounds(bounds, 56);
    }
  }

  function syncActiveEngine() {
    if (state.engine === "leaflet") syncLeaflet();
    else if (state.engine === "google") syncGoogleMaps();
    else if (state.engine === "svg") renderSvgMap();
  }

  function updateRouteSummary() {
    const bar = document.getElementById("map-route-summary");
    if (!bar) return;

    if (!state.selectedId || !CONFIG.locations[state.selectedId]) {
      bar.textContent = "Select any campus spot to preview its walking route.";
      return;
    }

    const loc = CONFIG.locations[state.selectedId];
    const rec = state.recommendations[state.selectedId];
    if (!rec) {
      bar.textContent = `Route to ${loc.name} — calculating walking time…`;
      return;
    }

    const dist =
      rec.distanceMeters != null
        ? `${Math.round(rec.distanceMeters)} m`
        : "campus path";
    const walk = `${Math.round(rec.walkMinutes)} min walk`;
    const actionText =
      rec.action === "LEAVE_NOW"
        ? "Leave now"
        : `Wait ${Math.round(rec.leaveInMinutes)} min, then leave`;

    bar.textContent = `${state.userOrigin.label} to ${loc.name}: ${dist}, ~${walk} — ${actionText}.`;
  }

  function selectDestination(locationId, notifyApp = false) {
    state.selectedId = locationId && CONFIG.locations[locationId] ? locationId : null;
    syncActiveEngine();
    updateRouteSummary();

    if (state.selectedId) {
      const dest = CONFIG.locations[state.selectedId];
      if (state.engine === "leaflet" && state.leafletMap) {
        const bounds = window.L.latLngBounds([
          [state.userOrigin.lat, state.userOrigin.lng],
          [dest.lat, dest.lng],
        ]);
        state.leafletMap.fitBounds(bounds, { padding: [64, 64], maxZoom: 17 });
      } else if (state.engine === "google" && state.googleMap && window.google?.maps) {
        const bounds = new window.google.maps.LatLngBounds();
        bounds.extend({ lat: state.userOrigin.lat, lng: state.userOrigin.lng });
        bounds.extend({ lat: dest.lat, lng: dest.lng });
        state.googleMap.fitBounds(bounds, 72);
      }
    } else {
      fitCampusBounds();
    }

    if (notifyApp && typeof state.onSelectCallback === "function") {
      state.onSelectCallback(state.selectedId);
    }
  }

  function bootFallbackMap() {
    if (state.engine) return;
    if (!initLeaflet()) {
      initSvgFallback();
    }
    syncActiveEngine();
    updateRouteSummary();
  }

  window.initCampusMap = function () {
    if (!initGoogleMaps()) {
      bootFallbackMap();
    }
  };

  window.gm_authFailure = function () {
    console.warn("Google Maps authentication failed; falling back to Leaflet map.");
    state.engine = null;
    bootFallbackMap();
  };

  window.addEventListener("campusflow:themechange", (event) => {
    state.theme = event.detail?.theme === "dark" ? "dark" : "light";
    if (state.engine === "leaflet") {
      applyLeafletTiles();
      syncLeaflet();
    } else if (state.engine === "google") {
      syncGoogleMaps();
    } else if (state.engine === "svg") {
      renderSvgMap();
    }
  });

  window.CampusMap = {
    init({ hasGoogleMapsKey = false, onSelect = null } = {}) {
      state.onSelectCallback = onSelect;
      if (!hasGoogleMapsKey) {
        bootFallbackMap();
      } else {
        // Fallback if Google Maps fails to load within 4 seconds.
        window.setTimeout(() => {
          if (!state.engine) bootFallbackMap();
        }, 4000);
      }
    },

    setOrigin({ lat, lng, isLiveGps = false, label = "Campus Center" }) {
      state.userOrigin = { lat, lng, isLiveGps, label };
      syncActiveEngine();
      updateRouteSummary();
      if (state.engine === "leaflet" || state.engine === "google") {
        setMapStatus(isLiveGps ? "Live GPS" : "Campus view", "live");
      }
    },

    updateData({ queues, recommendations }) {
      if (queues) state.queues = queues;
      if (recommendations) state.recommendations = recommendations;
      syncActiveEngine();
      updateRouteSummary();
    },

    focus(locationId) {
      selectDestination(locationId, false);
    },

    resetView() {
      selectDestination(null, true);
    },
  };
})();
