/**
 * Platform detection utilities (browser-only).
 */

export type Platform = 'ios' | 'android' | 'web';

/** Get the current platform */
export function getPlatform(): Platform {
  return 'web';
}

/** Check if running on a specific platform */
export function isPlatform(platform: Platform): boolean {
  return getPlatform() === platform;
}

/** Check if running on iOS (native app) */
export function isIOS(): boolean {
  return false;
}

/** Check if running on Android (native app) */
export function isAndroid(): boolean {
  return false;
}

/** Check if running as a native app (iOS or Android) */
export function isNative(): boolean {
  return false;
}

/** Check if running in a web browser */
export function isWeb(): boolean {
  return true;
}
