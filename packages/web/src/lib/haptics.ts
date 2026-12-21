/**
 * Haptic feedback utilities (browser no-ops).
 */

export type ImpactWeight = 'light' | 'medium' | 'heavy';
export type NotificationFeedback = 'success' | 'warning' | 'error';

/** Trigger impact haptic feedback (no-op on web) */
export async function hapticImpact(_style: ImpactWeight = 'medium'): Promise<void> {}

/** Trigger notification haptic feedback (no-op on web) */
export async function hapticNotification(_type: NotificationFeedback = 'success'): Promise<void> {}

/** Trigger a one-shot selection haptic (no-op on web) */
export async function hapticSelection(): Promise<void> {}
