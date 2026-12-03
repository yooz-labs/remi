import type { ScreenSnapshot } from '../terminal/screen.ts';

/** The documented footer is a pair of adjacent live rows, not a transcript match. */
export function hasClaudeLimitWait(screen: ScreenSnapshot): boolean {
  const lines = screen.lines.slice(-6);
  const time = '(?:[1-9]|1[0-2]):[0-5][0-9](?:am|pm)';
  const quota = new RegExp(`^\\s*Usage limit reached · limit resets (${time})\\s*$`, 'i');
  const footer = new RegExp(`^\\s*Continuing automatically at (${time}) · Esc to cancel\\s*$`, 'i');
  for (let i = 0; i + 1 < lines.length; i++) {
    const first = quota.exec(lines[i] ?? '');
    const second = footer.exec(lines[i + 1] ?? '');
    if (first?.[1]?.toLowerCase() === second?.[1]?.toLowerCase() && first?.[1]) return true;
  }
  return false;
}

export interface ClaudeWaitObservation {
  readonly since: number;
}

/** A tracker belongs to one runtime; retirement fences callbacks from the old runtime. */
export class ClaudeLimitWait {
  private current: ClaudeWaitObservation | undefined;
  private clearedAtRevision = -1;
  private retired = false;

  observe(
    screen: ScreenSnapshot | null,
    revision: number,
    now: number,
  ): ClaudeWaitObservation | undefined {
    if (this.retired) return undefined;
    if (!screen || !hasClaudeLimitWait(screen)) {
      this.current = undefined;
      return undefined;
    }
    if (revision <= this.clearedAtRevision) return this.current;
    this.current ??= { since: now };
    return this.current;
  }

  clear(revision: number): void {
    if (this.retired) return;
    this.current = undefined;
    this.clearedAtRevision = Math.max(this.clearedAtRevision, revision);
  }

  retire(): void {
    this.current = undefined;
    this.retired = true;
  }
}
