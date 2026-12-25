/** What waits behind everything else on one encrypted machine channel: screens and images. */
import { type MediaForward, RelayMediaLane } from '../media/relay-lane.ts';
import { RelayTerminalView } from '../terminal/relay-view.ts';

export interface RelayLaneChannel {
  /** Nothing else is queued, arrives, runs or is still on its way out. */
  readonly idle: () => boolean;
  /**
   * Gives `original` its counter, or gives undefined when it should be tried again. It throws when
   * the frame may not be sent. `current` is asked right before.
   */
  readonly enqueue: (
    lane: 'terminal' | 'media',
    original: string,
    current?: () => boolean,
  ) => Promise<void> | undefined;
  /**
   * Puts a refusal of the images into the ordinary queue: it waits for nothing that runs. False
   * when that queue is full.
   */
  readonly refuse: (original: string) => boolean;
  /** Gives a request about an image to its session. */
  readonly forwardMedia: MediaForward;
  /** Whether a part of the session's last history load did not reach the device. */
  readonly loadFailed: (sessionId: string) => boolean;
  readonly log: (line: string) => void;
}

/**
 * Control replies of the terminal go first. A screen and an image that both wait take turns, so at
 * most one of each is ahead of an answer on a slow connection, and neither holds the other up.
 */
export function createRelayLanes({
  idle,
  enqueue,
  refuse,
  forwardMedia,
  loadFailed,
  log,
}: RelayLaneChannel): {
  readonly terminal: RelayTerminalView;
  readonly media: RelayMediaLane;
} {
  let last: 'terminal' | 'media' | undefined;
  const terminal: RelayTerminalView = new RelayTerminalView(
    () => idle() && !(last === 'terminal' && media.waiting),
    (original, current) => {
      const screen = terminal.waiting === 'frame';
      const sent = enqueue('terminal', original, current);
      if (sent && screen) last = 'terminal';
      return sent;
    },
    log,
  );
  const media: RelayMediaLane = new RelayMediaLane(
    () =>
      idle() &&
      terminal.waiting !== 'control' &&
      !(last === 'media' && terminal.waiting === 'frame'),
    (original, current) => {
      const sent = enqueue('media', original, current);
      if (sent) last = 'media';
      return sent;
    },
    log,
    forwardMedia,
    loadFailed,
    refuse,
  );
  return { terminal, media };
}
