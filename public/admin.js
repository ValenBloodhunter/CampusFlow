import {
  subscribeToQueues,
  changeQueue,
  setQueue,
  applyPreset,
  normalizeQueues,
} from "/firebase.js";
import { initThemeToggle } from "/theme.js";

const CONFIG = window.__CAMPUS_CONFIG__ || {
  campusCenter: { lat: 16.4632, lng: 80.5064 },
};

const LOCATION_IDS = ["library", "cafeteria", "admin"];

const statusEl = document.getElementById("admin-status");
const liveStatusEl = document.getElementById("live-status");
const liveDotEl = document.getElementById("live-dot");

let latestQueues = normalizeQueues({});
let previewRun = 0;

function setStatus(message) {
  if (statusEl) statusEl.textContent = message;
}

function setLiveSync(status) {
  if (liveStatusEl) liveStatusEl.textContent = status.label || "Live sync active";
  if (liveDotEl) {
    liveDotEl.dataset.state = status.connected ? "connected" : "reconnecting";
  }
}

async function refreshStudentPreviews() {
  const runId = ++previewRun;

  await Promise.all(
    LOCATION_IDS.map(async (id) => {
      const queue = latestQueues[id];
      const badge = document.getElementById(`admin-${id}-preview`);
      if (!queue || !badge) return;

      try {
        const res = await fetch("/api/recommend", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            latitude: CONFIG.campusCenter.lat,
            longitude: CONFIG.campusCenter.lng,
            originMode: "campus",
            locationId: id,
            count: queue.count,
            avgServiceSeconds: queue.avgServiceSeconds,
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rec = await res.json();
        if (runId !== previewRun) return;

        if (rec.action === "LEAVE_NOW") {
          badge.textContent = "Leave now";
          badge.dataset.tone = "go";
        } else {
          badge.textContent = `Wait ${Math.round(rec.leaveInMinutes)} min`;
          badge.dataset.tone = rec.crowdLevel === "high" ? "busy" : "wait";
        }
      } catch {
        if (runId === previewRun) {
          badge.textContent = "Preview unavailable";
          badge.dataset.tone = "neutral";
        }
      }
    })
  );
}

function renderQueues(queues) {
  latestQueues = normalizeQueues(queues);

  for (const id of LOCATION_IDS) {
    const entry = latestQueues[id];
    const countEl = document.getElementById(`admin-${id}-count`);
    const serviceInput = document.getElementById(`service-${id}`);

    if (countEl) {
      countEl.textContent = String(entry.count);
    }

    if (serviceInput && document.activeElement !== serviceInput) {
      serviceInput.value = String(Math.round(entry.avgServiceSeconds));
    }

    // Disable decrement buttons when count is already 0.
    document
      .querySelectorAll(`button[data-location="${id}"][data-delta]`)
      .forEach((btn) => {
        const delta = Number(btn.dataset.delta);
        if (delta < 0) {
          btn.disabled = entry.count <= 0;
        }
      });
  }

  refreshStudentPreviews();
}

async function handleStepClick(button) {
  const locationId = button.dataset.location;
  const delta = Number(button.dataset.delta);

  try {
    button.disabled = true;
    setStatus(`Updating ${locationId} queue…`);
    const updated = await changeQueue(locationId, delta);
    if (updated) renderQueues(updated);
    setStatus("Queue updated. Connected student dashboards refreshed.");
  } catch (error) {
    console.error(error);
    setStatus(`Update failed: ${error.message}`);
  } finally {
    renderQueues(latestQueues);
    button.disabled = Number(button.dataset.delta) < 0 && latestQueues[locationId].count <= 0;
  }
}

async function handleResetClick(button) {
  const locationId = button.dataset.reset;
  try {
    button.disabled = true;
    setStatus(`Resetting ${locationId} queue to 0…`);
    const updated = await setQueue(locationId, { count: 0 });
    if (updated) renderQueues(updated);
    setStatus("Queue reset to 0.");
  } catch (error) {
    console.error(error);
    setStatus(`Reset failed: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

async function handleSaveService(button) {
  const locationId = button.dataset.saveService;
  const input = document.getElementById(`service-${locationId}`);
  const value = Number(input?.value);

  if (!Number.isFinite(value) || value < 5 || value > 1800) {
    setStatus("Service pace must be between 5 and 1800 seconds per person.");
    return;
  }

  try {
    button.disabled = true;
    setStatus(`Saving service pace for ${locationId}…`);
    const updated = await setQueue(locationId, { avgServiceSeconds: value });
    if (updated) renderQueues(updated);
    setStatus(`Service pace saved (${Math.round(value)} sec/person).`);
  } catch (error) {
    console.error(error);
    setStatus(`Save failed: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

async function handlePresetClick(button) {
  const preset = button.dataset.preset;
  try {
    button.disabled = true;
    setStatus(`Applying "${preset.replace("_", " ")}" scenario…`);
    const updated = await applyPreset(preset);
    if (updated) renderQueues(updated);
    setStatus("Scenario applied. All student dashboards updated.");
  } catch (error) {
    console.error(error);
    setStatus(`Scenario failed: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

function wireControls() {
  document
    .querySelectorAll("button[data-location][data-delta]")
    .forEach((btn) => btn.addEventListener("click", () => handleStepClick(btn)));

  document
    .querySelectorAll("button[data-reset]")
    .forEach((btn) => btn.addEventListener("click", () => handleResetClick(btn)));

  document
    .querySelectorAll("button[data-save-service]")
    .forEach((btn) => btn.addEventListener("click", () => handleSaveService(btn)));

  document
    .querySelectorAll("button[data-preset]")
    .forEach((btn) => btn.addEventListener("click", () => handlePresetClick(btn)));
}

initThemeToggle();
wireControls();

subscribeToQueues(
  (queues) => {
    renderQueues(queues);
    setStatus("Live sync ready. Changes propagate immediately.");
  },
  (status) => {
    setLiveSync(status);
  }
);
