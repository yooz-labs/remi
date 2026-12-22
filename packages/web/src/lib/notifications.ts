/**
 * Notification utilities for Remi (browser-safe surface).
 */

export function foregroundUsageMarker(data: unknown): { route: 'usage' } | undefined {
  return typeof data === 'object' && data !== null && 'kind' in data && data.kind === 'usage_warning'
    ? { route: 'usage' }
    : undefined;
}

export function foregroundNotificationTap(extra: unknown): { kind: 'usage_warning' } | null {
  return typeof extra === 'object' && extra !== null && 'route' in extra && extra.route === 'usage'
    ? { kind: 'usage_warning' }
    : null;
}

/** Deliver a plain remote push tap using the same data the native plugin received. */
export function dispatchPushDefaultTap(
  data: Record<string, string>,
  dispatch: (detail: Record<string, string>) => void,
): void {
  dispatch(data);
}

/** Callback for when device token is received */
type TokenCallback = (token: string) => void;

/**
 * Browser-only build does not register native local or APNS notifications.
 */
export async function initNotifications(_onToken?: TokenCallback): Promise<boolean> {
  return false;
}

/** Get the current device token (always null in browser builds) */
export function getDeviceToken(): string | null {
  return null;
}

/** Set whether notification sounds are enabled (no-op in browser builds) */
export function setSoundEnabled(_enabled: boolean): void {}

/**
 * Check the current notification permission state (browser-safe default).
 */
export async function checkNotificationPermission(): Promise<'granted' | 'denied' | 'prompt'> {
  return 'granted';
}

/** Open the app's iOS Settings page so the user can manage notification permissions */
export function openNotificationSettings(): void {
  window.open('app-settings:', '_system');
}

/**
 * Clear the delivered notification for a resolved question (no-op on web).
 */
export async function dismissDeliveredNotification(_questionId: string): Promise<void> {}

/** Send a local notification for a question/permission prompt (no-op on web). */
export async function notifyQuestion(_sessionName: string, _prompt: string): Promise<void> {}

/** Send a local notification for a session error (no-op on web). */
export async function notifySessionError(_sessionName: string, _error: string): Promise<void> {}
