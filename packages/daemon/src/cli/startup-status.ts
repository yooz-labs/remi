import * as fs from 'node:fs';
import * as path from 'node:path';
import { remiHome } from '../config/remi-home.ts';
import { writeToLog } from './log-file.ts';
import { isWrapperMode } from './logger.ts';
import { detectGitInfo } from './startup-env.ts';
import { type RemiStatus, StatusWriter } from './status-writer.ts';

interface CreateStartupStatusDeps {
  readonly cliDaemonMode: boolean;
  readonly REMI_VERSION: string;
  readonly serveMode: boolean;
}

export function createStartupStatus(deps: CreateStartupStatusDeps) {
  const { REMI_VERSION } = deps;

  // ---------------------------------------------------------------------------
  // Paths and utilities for log file and status file (used in wrapper mode)
  // ---------------------------------------------------------------------------
  const REMI_DIR = remiHome();
  const LOG_FILE = path.join(REMI_DIR, 'remi.log');
  const DAEMON_STATUS_FILE = path.join(REMI_DIR, 'daemon-status.json');
  // Status file is per-port so multiple wrapper sessions don't overwrite each other.
  // The statusline script uses $REMI_PORT to read the correct file.
  let STATUS_FILE = path.join(REMI_DIR, 'status.json'); // Updated after PORT is resolved

  function ensureRemiDir(): void {
    fs.mkdirSync(REMI_DIR, { recursive: true });
  }

  // ---------------------------------------------------------------------------
  // Status file for status line integration
  // Guard: only writes in wrapper mode (wrapperMode is set during arg parsing)
  // ---------------------------------------------------------------------------

  const gitInfo = detectGitInfo();

  // #754/#755: the StatusWriter is constructed before the AdapterRegistry and
  // SessionRegistry exist, so its broadcast + attach-state deps are late-bound
  // through these slots (assigned right after the AdapterRegistry below).
  let remiStatusBroadcast: ((status: Readonly<RemiStatus>) => void) | null = null;
  let remiAttachState: (() => { attached: boolean; queuedCount: number } | null) | null = null;

  const statusWriter = new StatusWriter(
    {
      pid: process.pid,
      connections: 0,
      sessionStatus: 'starting',
      adapters: [],
      wsPort: 0,
      sessionId: null,
      repo: gitInfo.repo,
      branch: gitInfo.branch,
      version: REMI_VERSION,
    },
    {
      // daemon-status.json belongs EXCLUSIVELY to the hub (#542, #740 review):
      // every session daemon — hub-spawned (REMI_SPAWNED_CHILD, set by
      // spawnRemiDaemon for ANY parent handling create_session_request) or a
      // manually run `remi --daemon` — writes the per-port status-<PORT>.json
      // a wrapper does. Two writers on daemon-status.json would race, and
      // `remi stop`/`status` resolve the hub through that file; per-port is
      // also what the Claude statusline script reads ($REMI_PORT-keyed).
      getTargetFile: () =>
        deps.serveMode && process.env['REMI_SPAWNED_CHILD'] !== '1'
          ? DAEMON_STATUS_FILE
          : STATUS_FILE,
      isEnabled: () => isWrapperMode() || deps.cliDaemonMode,
      writeLog: writeToLog,
      getAttachState: () => remiAttachState?.() ?? null,
      broadcast: (status) => remiStatusBroadcast?.(status),
    },
  );

  const remiStatus: Readonly<RemiStatus> = statusWriter.state;
  const updateRemiStatus = (patch: Partial<RemiStatus>): void => statusWriter.update(patch);
  const cleanupStatusFile = (): void => statusWriter.cleanup();
  return {
    REMI_DIR,
    updateRemiStatus,
    get STATUS_FILE() {
      return STATUS_FILE;
    },
    set STATUS_FILE(value: string) {
      STATUS_FILE = value;
    },
    statusWriter,
    remiStatus,
    get remiStatusBroadcast() {
      return remiStatusBroadcast;
    },
    set remiStatusBroadcast(value: ((status: Readonly<RemiStatus>) => void) | null) {
      remiStatusBroadcast = value;
    },
    get remiAttachState() {
      return remiAttachState;
    },
    set remiAttachState(value: (() => { attached: boolean; queuedCount: number } | null) | null) {
      remiAttachState = value;
    },
    cleanupStatusFile,
    ensureRemiDir,
    LOG_FILE,
  };
}
