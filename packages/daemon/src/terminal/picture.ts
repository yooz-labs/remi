import type { IBufferLine } from '@xterm/headless';

import type { TerminalPictureRow } from '@remi/shared';

export function defaultStyles(row: TerminalPictureRow): TerminalPictureRow {
  return { ...row, palette: '', runs: '' };
}

export function projectRow(line: IBufferLine, columns: number, styled = true): TerminalPictureRow {
  const geometry = Buffer.alloc(columns * 2);
  const runs = Buffer.alloc(styled ? columns * 4 : 0);
  const palette = new Map<number, number>();
  let attributes = 0;
  let geometryBytes = 0;
  let runBytes = 0;
  let text = '';
  let cell = line.getCell(0);
  for (let column = 0; column < columns; column++) {
    cell = line.getCell(column, cell);
    if (!cell || cell.isInvisible()) throw new Error('Unsupported terminal cell');
    const width = cell.getWidth();
    if (width === 0) continue;
    if (width < 1 || width > 2 || column + width > columns)
      throw new Error('Unsupported terminal geometry');
    const characters = cell.getChars() || ' ';
    const count = [...characters].length;
    if (Buffer.byteLength(characters) > 64) throw new Error('Unsupported terminal cell');
    text += characters;
    if (width !== 1 || count !== 1) {
      geometry[geometryBytes++] = column;
      geometry[geometryBytes++] = (width - 1) * 64 + count - 1;
    }
    if (!styled) continue;
    const foreground = cell.isFgDefault() ? 0 : cell.getFgColor() + (cell.isFgRGB() ? 257 : 1);
    const background = cell.isBgDefault() ? 0 : cell.getBgColor() + (cell.isBgRGB() ? 257 : 1);
    const style =
      paletteIndex(palette, foreground) |
      (paletteIndex(palette, background) << 9) |
      (cell.isInverse() ? 1 << 18 : 0);
    if (style !== attributes) {
      runs.writeUInt32LE(column | (style << 8), runBytes);
      runBytes += 4;
      attributes = style;
    }
  }
  const colors = Buffer.alloc(palette.size * 4);
  for (const [color, index] of palette) colors.writeUInt32LE(color, (index - 1) * 4);
  return {
    text: text.replace(/ +$/u, ''),
    geometry: geometry.toString('base64url', 0, geometryBytes),
    palette: colors.toString('base64url'),
    runs: runs.toString('base64url', 0, runBytes),
  };
}

function paletteIndex(palette: Map<number, number>, color: number): number {
  if (!color) return 0;
  const index = palette.get(color) ?? palette.size + 1;
  palette.set(color, index);
  return index;
}
