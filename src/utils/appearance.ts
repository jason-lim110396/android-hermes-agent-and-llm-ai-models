// Persisted appearance preferences: the app theme and high-contrast mode.
//
// Both are written by Settings, but Settings is a lazily-mounted tab, so the
// old code only ever touched the document while that tab was open: the
// prerendered <html> carries neither `data-theme` nor `high-contrast-mode`,
// nothing re-applied them on boot, and a chosen AMOLED-black theme silently
// reverted to the default on every restart (high contrast only came back if
// and when the Settings tab was visited again).
//
// This module owns the storage keys, the writes and the document mutations so
// the boot path and the Settings UI can never drift apart. Every access is
// best effort: blocked storage or a missing document must never break startup,
// and nothing here runs at module scope - the static export renders without a
// document.

export const APP_THEME_STORAGE_KEY = 'hermes_app_theme';
export const HIGH_CONTRAST_STORAGE_KEY = 'hermes_high_contrast';
export const DEFAULT_THEME = 'cyber-dark';

/** The stored theme id, or the default when storage is unavailable. */
export function getStoredTheme(): string {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  try {
    return window.localStorage.getItem(APP_THEME_STORAGE_KEY) || DEFAULT_THEME;
  } catch (_) {
    return DEFAULT_THEME;
  }
}

/** The stored high-contrast flag; false when storage is unavailable. */
export function getStoredHighContrast(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(HIGH_CONTRAST_STORAGE_KEY) === 'true';
  } catch (_) {
    return false;
  }
}

/** Put the theme on the document. No-op during the server render. */
export function applyTheme(themeId: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.documentElement.setAttribute('data-theme', themeId);
  } catch (_) {}
}

/** Put the high-contrast class on the document. No-op during the server render. */
export function applyHighContrast(enabled: boolean): void {
  if (typeof document === 'undefined') return;
  try {
    document.documentElement.classList.toggle('high-contrast-mode', enabled);
  } catch (_) {}
}

/** Persist and apply the theme in one step (Settings selection). */
export function setStoredTheme(themeId: string): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(APP_THEME_STORAGE_KEY, themeId);
    } catch (_) {}
  }
  applyTheme(themeId);
}

/** Persist and apply high contrast in one step (Settings toggle). */
export function setStoredHighContrast(enabled: boolean): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(HIGH_CONTRAST_STORAGE_KEY, String(enabled));
    } catch (_) {}
  }
  applyHighContrast(enabled);
}

/**
 * Re-apply both persisted preferences to the document. Called once after the
 * app mounts, before any tab renders its own chrome, so a restart restores
 * the appearance the user chose instead of the prerendered default.
 */
export function applyStoredAppearance(): void {
  applyTheme(getStoredTheme());
  applyHighContrast(getStoredHighContrast());
}
