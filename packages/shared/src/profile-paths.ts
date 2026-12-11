export const PROFILE_PATH_MARKER = '<path>';

/**
 * Replace local filesystem paths and home-relative runs with {@link PROFILE_PATH_MARKER}
 * before escaping text for display (J17 (a)).
 *
 * Avoids regex lookbehind so older WebViews (iOS 15 Safari) parse it without syntax errors.
 */
export function replaceLocalPaths(text: string): string {
  return text.replace(
    /(^|[\s(=,:"'])([/~][^\s),"']*)/g,
    (_match, prefix: string) => `${prefix}${PROFILE_PATH_MARKER}`,
  );
}
