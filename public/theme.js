const STORAGE_KEY = "campusflow-theme";
const META_COLORS = {
  light: "#f6f7f9",
  dark: "#0b111b",
};

function getSystemTheme() {
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function getActiveTheme() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === "light" || saved === "dark") {
    return saved;
  }
  return document.documentElement.dataset.theme || getSystemTheme();
}

export function applyTheme(theme, { persist = true } = {}) {
  const normalized = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = normalized;
  document.documentElement.style.colorScheme = normalized;

  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota / private-mode errors.
    }
  }

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", META_COLORS[normalized]);
  }

  const toggleBtn = document.getElementById("theme-toggle");
  if (toggleBtn) {
    const isDark = normalized === "dark";
    toggleBtn.setAttribute("aria-pressed", String(isDark));
    toggleBtn.setAttribute(
      "aria-label",
      isDark ? "Switch to light theme" : "Switch to dark theme"
    );
    const label = toggleBtn.querySelector("[data-theme-label]");
    if (label) {
      label.textContent = isDark ? "Dark" : "Light";
    }
  }

  window.dispatchEvent(
    new CustomEvent("campusflow:themechange", { detail: { theme: normalized } })
  );
}

export function initThemeToggle() {
  applyTheme(getActiveTheme(), { persist: false });

  const toggleBtn = document.getElementById("theme-toggle");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const next = getActiveTheme() === "dark" ? "light" : "dark";
      applyTheme(next, { persist: true });
    });
  }

  if (window.matchMedia) {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleMediaChange = (event) => {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved !== "light" && saved !== "dark") {
        applyTheme(event.matches ? "dark" : "light", { persist: false });
      }
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleMediaChange);
    }
  }
}
