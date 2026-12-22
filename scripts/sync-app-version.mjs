#!/usr/bin/env bun
/**
 * Validate and bump the native apps' version line (config/app-release.json),
 * decoupled from the daemon/npm version (#658).
 *
 * The legacy Capacitor iOS Xcode shell (packages/web/ios) has been retired;
 * scripts/testflight-ios.sh and packages/native/scripts/testflight-native-macos.sh
 * read config/app-release.json directly and pass MARKETING_VERSION /
 * CURRENT_PROJECT_VERSION as archive build settings.
 *
 * Usage:
 *   bun scripts/sync-app-version.mjs                  # validate config and print version
 *   bun scripts/sync-app-version.mjs --bump-build     # buildNumber++ atomically in config
 *   bun scripts/sync-app-version.mjs --build 42       # validate a one-off build-number override
 *   bun scripts/sync-app-version.mjs --marketing 0.2.0 # validate a one-off marketing override
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'config', 'app-release.json');
const READERS = 'scripts/testflight-ios.sh and packages/native/scripts/testflight-native-macos.sh';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--build') {
      if (i + 1 >= argv.length) {
        console.error('sync-app-version: --build requires a value');
        process.exit(1);
      }
      out.build = argv[++i];
    } else if (arg === '--marketing') {
      if (i + 1 >= argv.length) {
        console.error('sync-app-version: --marketing requires a value');
        process.exit(1);
      }
      out.marketing = argv[++i];
    } else if (arg === '--bump-build') {
      out.bumpBuild = true;
    } else {
      console.error(`sync-app-version: unknown argument "${arg}"`);
      process.exit(1);
    }
  }
  return out;
}

function writeJsonAtomic(path, data) {
  const tmpPath = join(dirname(path), `.app-release.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch (cleanupErr) {
      if (cleanupErr?.code !== 'ENOENT') {
        const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        console.error(`sync-app-version: failed to remove temp file "${tmpPath}": ${message}`);
      }
    }
    throw err;
  }
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));

// Validate everything that can abort BEFORE mutating config on disk, so a bad
// input never leaves config/app-release.json corrupted or burns a build number.
const marketing = String(args.marketing ?? config.marketingVersion);
if (!/^\d+\.\d+\.\d+$/.test(marketing)) {
  console.error(`sync-app-version: invalid marketingVersion "${marketing}" (want X.Y.Z)`);
  process.exit(1);
}

const rawConfigBuild = config.buildNumber;
const configBuildNum = Number(rawConfigBuild);
const configBuildValid =
  typeof rawConfigBuild === 'number' && Number.isInteger(configBuildNum) && configBuildNum >= 0;

if (args.bumpBuild && !configBuildValid) {
  console.error(
    `sync-app-version: config buildNumber is not a non-negative integer: ${JSON.stringify(rawConfigBuild)}`,
  );
  process.exit(1);
}

if (args.build !== undefined && !/^\d+$/.test(String(args.build))) {
  console.error(
    `sync-app-version: invalid build number "${args.build}" (want a non-negative integer)`,
  );
  process.exit(1);
}

if (args.build === undefined && !configBuildValid) {
  console.error(
    `sync-app-version: config buildNumber is not a non-negative integer: ${JSON.stringify(rawConfigBuild)}`,
  );
  process.exit(1);
}

// --bump-build increments the source-of-truth build number and persists it
// atomically, so every TestFlight upload gets a fresh CFBundleVersion (App
// Store Connect rejects duplicates).
if (args.bumpBuild) {
  config.buildNumber = configBuildNum + 1;
  writeJsonAtomic(CONFIG_PATH, config);
  console.log(
    `sync-app-version: bumped buildNumber -> ${config.buildNumber} in config/app-release.json`,
  );
}

const build = String(args.build ?? config.buildNumber);
const hasOverride = args.marketing !== undefined || args.build !== undefined;
const note = hasOverride ? ' (override; config/app-release.json not updated for overrides)' : '';
console.log(`sync-app-version: ${marketing} (build ${build})${note} — read by ${READERS}`);
