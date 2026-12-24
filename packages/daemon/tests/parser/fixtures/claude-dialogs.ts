/**
 * Raw PTY bytes of Claude Code permission dialogs, captured live (no mocks).
 *
 * `WRAPPED_DIRECTORY_DIALOG` is the dialog from the #1134 reproduction
 * (Claude Code 2.1.287, 120 columns, auto-approve off): a `Bash` permission
 * whose `permission_suggestions` were `addDirectories` + `setMode`, rendered
 * as THREE options. Option 2's label is longer than the terminal, so Claude
 * wraps it onto a second row, and every word is placed by cursor-column
 * jumps (`ESC[nG`) instead of spaces. Only the directory path is changed from
 * the capture (it named a local scratch directory); the escape sequences,
 * wrap point and layout are as recorded.
 *
 * The hook built FOUR options for this dialog; a phone "No" typed `4`,
 * Claude ignored it, and the Enter after it confirmed "1. Yes".
 */
export const WRAPPED_DIRECTORY_DIALOG = [
  '\r\u001b[1C\u001b[1B\u001b[39mDo you want to proceed?\u001b[K\r\r\n',
  '\u001b[2G\u001b[38;2;177;185;249m❯\u001b[4G\u001b[38;2;153;153;153m1.\u001b[7G\u001b[38;2;177;185;249mYes\u001b[39m\r\r\n',
  '\u001b[4G\u001b[38;2;153;153;153m2.\u001b[7G\u001b[39mYes,\u001b[12Gand\u001b[16Galways\u001b[23Gallow\u001b[29Gaccess\u001b[36Gto\u001b[39G',
  '\u001b[1m/private/tmp/remi-e5/-Users-dev-Documents-git-example-workspace/0f1e2d3c-4b5a-6978-86\u001b[22m\r\r\n',
  '\u001b[7G\u001b[1m66-00a1b2c3d4e5/scratchpad/spike/work/e5-classic-detached-no\u001b[68G\u001b[22mfrom\u001b[73Gthis\u001b[78Gproject\r\r\n',
  '\u001b[4G\u001b[38;2;153;153;153m3.\u001b[7G\u001b[39mNo\r\r\n',
  '\r\r\n',
  '\u001b[2G\u001b[38;2;153;153;153mEsc\u001b[6Gto\u001b[9Gcancel\u001b[16G·\u001b[18GTab\u001b[22Gto\u001b[25Gamend\u001b[39m\r\r\n',
  '\u001b[1C\u001b[6A',
].join('');

/** The directory `WRAPPED_DIRECTORY_DIALOG`'s option 2 grants, as the
 *  `addDirectories` suggestion names it. */
export const WRAPPED_DIRECTORY =
  '/private/tmp/remi-e5/-Users-dev-Documents-git-example-workspace/0f1e2d3c-4b5a-6978-8666-00a1b2c3d4e5/scratchpad/spike/work/e5-classic-detached-no';

/**
 * Claude Code 2.1.358 asks this after `/model <id>` in a conversation with a
 * warm cache (140 columns, recorded 2026-12-24 against a local model server,
 * unchanged). No hook and no OSC 7501 report says that it is open, so the
 * numbered box on the screen is the only sign of it (ADR 0053).
 */
export const SWITCH_MODEL_DIALOG = [
  '\u001b[H\r\u001b[35B\u001b[38;2;255;193;7m',
  '▔'.repeat(140),
  '\r\u001b[2C\u001b[1B\u001b[1mSwitch model?',
  '\r\u001b[2C\u001b[1B\u001b[22m\u001b[38;2;168;168;168mYour next response will be slower and use more tokens',
  '\r\u001b[2C\u001b[2B\u001b[39mThis\u001b[8Gconversation\u001b[21Gis\u001b[24Gcached\u001b[31Gfor\u001b[35G' +
    'the\u001b[39Gcurrent\u001b[47Gmodel.\u001b[54GSwitching\u001b[64Gto\u001b[67G\u001b[1mOpus 5.6\u001b[76G\u001b[22mmeans\u001b[82G' +
    'the\u001b[86Gfull\u001b[91Ghistory\u001b[99Ggets\u001b[104Gre-read.',
  '\r\u001b[2C\u001b[2B\u001b[38;2;177;185;249m❯\u001b[5G\u001b[38;2;168;168;168m1. \u001b[38;2;177;185;249mYes, switch to Opus 5.6',
  '\r\u001b[4C\u001b[1B\u001b[38;2;168;168;168m2. \u001b[39mNo,\u001b[12Ggo\u001b[15Gback',
  '\r\u001b[1B\u001b[K',
  '\r\u001b[2C\u001b[1B\u001b[38;2;168;168;168menter to confirm · esc\u001b[26Gt\u001b[28G cancel\u001b[39m\u001b[K\u001b[45;1H\u001b[42;3H',
].join('');
