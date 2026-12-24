import { parseThemeSetting, resolveEffectiveTheme } from '@/lib/theme';
import { type AppSettings, DEFAULT_SETTINGS } from '@/types';

export const LOCALSTORAGE_CONNECTIONS_KEY = 'remi-connections';
export const LOCALSTORAGE_SESSION_KEY = 'remi-last-session';
export const LOCALSTORAGE_SETTINGS_KEY = 'remi-settings';
export const LOCALSTORAGE_SESSION_DAEMONS_KEY = 'remi-session-daemons';

/**
 * Narrow an unknown JSON value to a non-empty string. Used at the
 * boundary between wire data (Record<string, unknown>) and typed UI
 * state so a daemon that ever sends a malformed STALE_BINDING payload
 * cannot corrupt the cached binding.
 */
export function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Validates an unknown JSON value as a string array (an empty array is a
 *  valid result -- e.g. `pendingQuestionIds` when a session has no pending
 *  questions left -- so this must not be confused with `asNonEmptyString`'s
 *  "absent" semantics). Returns undefined only when malformed. */
export function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((item) => typeof item === 'string') ? v : undefined;
}

export function rememberSessionDaemon(sessionId: string, url: string): void {
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SESSION_DAEMONS_KEY);
    const map = stored ? (JSON.parse(stored) as Record<string, string>) : {};
    if (map[sessionId] === url) return;
    map[sessionId] = url;
    localStorage.setItem(LOCALSTORAGE_SESSION_DAEMONS_KEY, JSON.stringify(map));
  } catch (err) {
    console.warn('[App] Failed to persist session-daemon map:', err);
  }
}

/**
 * Forget evicted phantom sessions in localStorage so they don't resurface on a
 * cold start (#577). Drops them from the session->daemon map and clears
 * remi-last-session if it points at one. Best-effort; storage errors are logged,
 * never thrown, so a quota/parse hiccup can't break the message handler.
 */
export function forgetEvictedSessions(evictedIds: readonly string[]): void {
  if (evictedIds.length === 0) return;
  const evicted = new Set(evictedIds);
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SESSION_DAEMONS_KEY);
    if (stored) {
      const map = JSON.parse(stored) as Record<string, string>;
      let changed = false;
      for (const id of evictedIds) {
        if (id in map) {
          delete map[id];
          changed = true;
        }
      }
      if (changed) localStorage.setItem(LOCALSTORAGE_SESSION_DAEMONS_KEY, JSON.stringify(map));
    }
    const last = localStorage.getItem(LOCALSTORAGE_SESSION_KEY);
    if (last && evicted.has(last)) localStorage.removeItem(LOCALSTORAGE_SESSION_KEY);
  } catch (err) {
    console.warn('[App] Failed to forget evicted sessions:', err);
  }
}

export function loadSettings(): AppSettings {
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SETTINGS_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      // theme flows into resolveEffectiveTheme's AppSettings['theme'] param, so a
      // hand-edited/corrupted stored value must be rejected here rather than
      // trusted through (#778 review).
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        theme: parseThemeSetting(parsed?.theme) ?? DEFAULT_SETTINGS.theme,
        imagesInChat: parsed?.imagesInChat === 'line' ? 'line' : DEFAULT_SETTINGS.imagesInChat,
      };
    }
  } catch (err) {
    console.warn('Failed to load settings, using defaults:', err);
  }
  return DEFAULT_SETTINGS;
}

/**
 * Save what a person changed, and only that: another tab can have changed the rest since this one
 * read it. Returns the settings as they are now.
 */
export function saveSettingsChange(shown: AppSettings, chosen: AppSettings): AppSettings {
  const changed = Object.fromEntries(
    Object.entries(chosen).filter(([key, value]) => shown[key as keyof AppSettings] !== value),
  );
  const settings: AppSettings = { ...loadSettings(), ...changed };
  try {
    localStorage.setItem(LOCALSTORAGE_SETTINGS_KEY, JSON.stringify(settings));
  } catch (err) {
    console.warn('Failed to save settings:', err);
    return chosen;
  }
  return settings;
}

export function applyTheme(theme: AppSettings['theme']) {
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.setAttribute('data-theme', resolveEffectiveTheme(theme, prefersDark));
}
