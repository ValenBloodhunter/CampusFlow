const VALID_LOCATION_IDS = new Set(["library", "cafeteria", "admin"]);
const LOCAL_STORAGE_KEY = "campusflow-local-queues";

export const DEFAULT_QUEUES = {
  library: { count: 2, avgServiceSeconds: 60 },
  cafeteria: { count: 14, avgServiceSeconds: 45 },
  admin: { count: 9, avgServiceSeconds: 120 },
};

const firebaseConfig = {
  apiKey: "AIzaSyCXOiiJnxS7SOiqUjyxKagGRUzvW1Evct4",
  authDomain: "campusflow-mvp-ce76e.firebaseapp.com",
  databaseURL: "https://campusflow-mvp-ce76e-default-rtdb.firebaseio.com",
  projectId: "campusflow-mvp-ce76e",
  storageBucket: "campusflow-mvp-ce76e.firebasestorage.app",
  messagingSenderId: "62049305133",
  appId: "1:62049305133:web:6ba9fce17f36e88480aea4",
};

const FIREBASE_TIMEOUT_MS = 2800;

let activeTransport = "pending"; // "firebase" | "local" | "pending"
let firebaseSdkPromise = null;
let broadcastChannel = null;

try {
  if ("BroadcastChannel" in window) {
    broadcastChannel = new BroadcastChannel("campusflow-queues");
  }
} catch {
  broadcastChannel = null;
}

export function normalizeQueues(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const result = {};

  for (const id of VALID_LOCATION_IDS) {
    const defaults = DEFAULT_QUEUES[id];
    const item = source[id] && typeof source[id] === "object" ? source[id] : {};

    const rawCount = Number(item.count);
    const count =
      Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : defaults.count;

    const rawService = Number(item.avgServiceSeconds);
    const avgServiceSeconds =
      Number.isFinite(rawService) && rawService > 0
        ? rawService
        : defaults.avgServiceSeconds;

    result[id] = {
      count,
      avgServiceSeconds,
      updatedAt: Number(item.updatedAt) || Date.now(),
    };
  }

  return result;
}

function readStoredQueues() {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return null;
    return normalizeQueues(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeStoredQueues(queues) {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(queues));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function mergeNewerQueues(current, incoming) {
  const base = normalizeQueues(current);
  const next = normalizeQueues(incoming);
  const merged = {};
  for (const id of VALID_LOCATION_IDS) {
    merged[id] =
      (next[id].updatedAt || 0) >= (base[id].updatedAt || 0) ? next[id] : base[id];
  }
  return merged;
}

async function loadFirebaseSdk() {
  if (!firebaseSdkPromise) {
    firebaseSdkPromise = Promise.all([
      import("https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js"),
    ]).then(([appMod, dbMod]) => {
      const app = appMod.initializeApp(firebaseConfig);
      const database = dbMod.getDatabase(app);
      return { database, ...dbMod };
    });
  }
  return firebaseSdkPromise;
}

function startLocalStream(onData, onStatus) {
  activeTransport = "local";
  let closed = false;
  let eventSource = null;
  let pollTimer = null;
  let sseErrors = 0;

  const notify = (payload, { persist = false } = {}) => {
    if (closed) return;
    const stored = readStoredQueues();
    const merged = stored ? mergeNewerQueues(stored, payload) : normalizeQueues(payload);
    if (persist) {
      writeStoredQueues(merged);
    }
    onData(merged);
  };

  // Emit locally cached state right away if present so UI updates instantaneously.
  const cached = readStoredQueues();
  if (cached) {
    onData(cached);
  }

  const fetchSnapshot = async () => {
    if (closed) return;
    try {
      const res = await fetch("/api/queues", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      onStatus?.({
        mode: "local",
        connected: true,
        label: "Live sync · Campus server",
      });
      notify(data);
    } catch (error) {
      console.error("Local queue snapshot failed:", error);
      onStatus?.({
        mode: "offline",
        connected: false,
        label: "Reconnecting to server…",
      });
    }
  };

  const ensurePolling = () => {
    if (pollTimer || closed) return;
    pollTimer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        fetchSnapshot();
      }
    }, 3500);
  };

  fetchSnapshot();

  if ("EventSource" in window) {
    eventSource = new EventSource("/api/queues/stream");
    eventSource.onmessage = (event) => {
      try {
        sseErrors = 0;
        const parsed = JSON.parse(event.data);
        onStatus?.({
          mode: "local",
          connected: true,
          label: "Live sync · Campus server",
        });
        notify(parsed);
      } catch (err) {
        console.error("Failed to parse queue stream payload:", err);
      }
    };
    eventSource.onerror = () => {
      if (closed) return;
      sseErrors += 1;
      // On stateless serverless hosts (e.g. Vercel), close SSE after transient error
      // and switch cleanly to lightweight polling + cross-tab sync.
      if (sseErrors >= 2) {
        eventSource?.close();
        eventSource = null;
        ensurePolling();
        onStatus?.({
          mode: "local",
          connected: true,
          label: "Live sync · Campus server",
        });
      }
    };
  } else {
    ensurePolling();
  }

  const handleBroadcast = (event) => {
    if (event?.data?.type === "queues" && event.data.payload) {
      const normalized = normalizeQueues(event.data.payload);
      writeStoredQueues(normalized);
      onData(normalized);
    }
  };
  broadcastChannel?.addEventListener("message", handleBroadcast);

  const handleStorage = (event) => {
    if (event.key === LOCAL_STORAGE_KEY && event.newValue) {
      try {
        onData(normalizeQueues(JSON.parse(event.newValue)));
      } catch {
        // Ignore malformed storage values.
      }
    }
  };
  window.addEventListener("storage", handleStorage);

  return () => {
    closed = true;
    eventSource?.close();
    if (pollTimer) window.clearInterval(pollTimer);
    broadcastChannel?.removeEventListener("message", handleBroadcast);
    window.removeEventListener("storage", handleStorage);
  };
}

export function subscribeToQueues(callback, onStatus) {
  if (typeof callback !== "function") {
    throw new TypeError("subscribeToQueues requires a callback function");
  }

  let unsubscribed = false;
  let firebaseUnsub = null;
  let localUnsub = null;
  let fallbackTriggered = false;
  let firebaseResponded = false;

  const activateLocalFallback = (reason) => {
    if (unsubscribed || fallbackTriggered) return;
    fallbackTriggered = true;
    if (firebaseUnsub) {
      try {
        firebaseUnsub();
      } catch {
        // Ignore cleanup errors.
      }
      firebaseUnsub = null;
    }
    if (reason) {
      console.info(`CampusFlow queue sync switched to server sync (${reason}).`);
    }
    localUnsub = startLocalStream(callback, onStatus);
  };

  const timeoutId = window.setTimeout(() => {
    if (!firebaseResponded) {
      activateLocalFallback("Firebase connection timed out");
    }
  }, FIREBASE_TIMEOUT_MS);

  loadFirebaseSdk()
    .then(({ database, ref, onValue }) => {
      if (unsubscribed || fallbackTriggered) return;

      const queuesRef = ref(database, "queues");
      firebaseUnsub = onValue(
        queuesRef,
        (snapshot) => {
          if (unsubscribed || fallbackTriggered) return;
          firebaseResponded = true;
          window.clearTimeout(timeoutId);
          activeTransport = "firebase";
          onStatus?.({
            mode: "firebase",
            connected: true,
            label: "Live sync · Firebase",
          });
          callback(normalizeQueues(snapshot.val()));
        },
        (error) => {
          window.clearTimeout(timeoutId);
          activateLocalFallback(error?.code || error?.message || "Firebase error");
        }
      );
    })
    .catch((error) => {
      window.clearTimeout(timeoutId);
      activateLocalFallback(error?.message || "Firebase SDK unavailable");
    });

  return () => {
    unsubscribed = true;
    window.clearTimeout(timeoutId);
    firebaseUnsub?.();
    localUnsub?.();
  };
}

async function mutateLocal(locationId, payload) {
  const response = await fetch(`/api/queues/${encodeURIComponent(locationId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(errBody.error || `Server update failed (${response.status})`);
  }

  const data = await response.json();
  const normalized = normalizeQueues(data.queues);
  writeStoredQueues(normalized);
  broadcastChannel?.postMessage({ type: "queues", payload: normalized });
  return normalized;
}

export async function changeQueue(locationId, delta) {
  if (!VALID_LOCATION_IDS.has(locationId)) {
    throw new Error(`Invalid locationId: ${locationId}`);
  }

  if (!Number.isFinite(delta) || !Number.isInteger(delta)) {
    throw new Error("Queue delta must be an integer");
  }

  if (activeTransport === "firebase") {
    try {
      const { database, ref, runTransaction } = await loadFirebaseSdk();
      const locRef = ref(database, `queues/${locationId}`);
      const defaults = DEFAULT_QUEUES[locationId];

      await runTransaction(locRef, (current) => {
        const prev = current && typeof current === "object" ? current : {};
        const currentCount = Number.isFinite(Number(prev.count))
          ? Number(prev.count)
          : defaults.count;
        const avgServiceSeconds =
          Number.isFinite(Number(prev.avgServiceSeconds)) &&
          Number(prev.avgServiceSeconds) > 0
            ? Number(prev.avgServiceSeconds)
            : defaults.avgServiceSeconds;

        return {
          ...prev,
          count: Math.max(0, Math.floor(currentCount) + delta),
          avgServiceSeconds,
          updatedAt: Date.now(),
        };
      });
      return;
    } catch (error) {
      console.warn("Firebase write failed, falling back to campus server:", error);
      activeTransport = "local";
    }
  }

  // Send computed count when cached state exists so stateless serverless instances stay consistent.
  const cached = readStoredQueues();
  if (cached && cached[locationId]) {
    const nextCount = Math.max(0, cached[locationId].count + delta);
    return mutateLocal(locationId, {
      count: nextCount,
      avgServiceSeconds: cached[locationId].avgServiceSeconds,
    });
  }

  return mutateLocal(locationId, { delta });
}

export async function setQueue(locationId, { count, avgServiceSeconds } = {}) {
  if (!VALID_LOCATION_IDS.has(locationId)) {
    throw new Error(`Invalid locationId: ${locationId}`);
  }

  const payload = {};
  if (count !== undefined) payload.count = Math.max(0, Math.floor(Number(count)));
  if (avgServiceSeconds !== undefined) {
    payload.avgServiceSeconds = Math.max(5, Math.round(Number(avgServiceSeconds)));
  }

  if (activeTransport === "firebase") {
    try {
      const { database, ref, runTransaction } = await loadFirebaseSdk();
      const locRef = ref(database, `queues/${locationId}`);
      const defaults = DEFAULT_QUEUES[locationId];

      await runTransaction(locRef, (current) => {
        const prev = current && typeof current === "object" ? current : {};
        return {
          ...prev,
          count:
            payload.count !== undefined
              ? payload.count
              : Number(prev.count ?? defaults.count),
          avgServiceSeconds:
            payload.avgServiceSeconds !== undefined
              ? payload.avgServiceSeconds
              : Number(prev.avgServiceSeconds ?? defaults.avgServiceSeconds),
          updatedAt: Date.now(),
        };
      });
      return;
    } catch (error) {
      console.warn("Firebase write failed, falling back to campus server:", error);
      activeTransport = "local";
    }
  }

  return mutateLocal(locationId, payload);
}

export async function applyPreset(presetName) {
  const response = await fetch("/api/queues/preset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ preset: presetName }),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(errBody.error || `Preset failed (${response.status})`);
  }

  const data = await response.json();
  const normalized = normalizeQueues(data.queues);

  if (activeTransport === "firebase") {
    try {
      const { database, ref, set } = await loadFirebaseSdk();
      await set(ref(database, "queues"), normalized);
      return normalized;
    } catch (error) {
      console.warn("Firebase preset write failed, continuing with campus server:", error);
      activeTransport = "local";
    }
  }

  writeStoredQueues(normalized);
  broadcastChannel?.postMessage({ type: "queues", payload: normalized });
  return normalized;
}

export function getActiveTransport() {
  return activeTransport;
}
