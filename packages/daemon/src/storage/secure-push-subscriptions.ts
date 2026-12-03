/** Restricted secure subscription records; mutations require the authorization lock (#1200). */
import { ECDH, createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type PushPreferences,
  type SecurePushRegistration,
  isSmallOrderPublicKey,
  relayV2,
} from '@remi/shared';
import { isAuthorityEpoch } from './authority-epoch.ts';
import { writeRestrictedJson } from './restricted-json.ts';

export interface StoredSecurePushSubscription extends SecurePushRegistration {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly authorizationEpoch: string;
  readonly enrollmentEpoch: string;
  readonly subscriptionEpoch: string;
  readonly pushPrefs: StoredPushPreferences;
  /** Missing only on pre-lease records, migrated under the store lock (#1272). */
  readonly lastSeenAt?: number;
  /** Monotonic expiry; changing the clock/config cannot revive an old epoch (#1272). */
  readonly leaseExpired?: true;
}
type StoredPushPreferences = Required<Omit<PushPreferences, 'usageWarning'>> &
  Pick<PushPreferences, 'usageWarning'>;
const OLD_PREFS = ['questions', 'turnComplete', 'harnessDenied', 'turnFailed'] as const;
const PREFS = [...OLD_PREFS, 'usageWarning'] as const;
const REGISTRATION = ['token', 'environment', 'pushPublicKey', 'keyVersion', 'pushPrefs'];
const STORED = [
  ...REGISTRATION,
  'publicKey',
  'fingerprint',
  'authorizationEpoch',
  'enrollmentEpoch',
  'subscriptionEpoch',
]
  .sort()
  .join(',');

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function normalizeSecureRegistration(
  value: unknown,
): SecurePushRegistration & { readonly pushPrefs: StoredPushPreferences } {
  if (
    !record(value) ||
    Object.keys(value).some((key) => !REGISTRATION.includes(key)) ||
    typeof value['token'] !== 'string' ||
    !/^(?:[0-9a-f]{2}){1,256}$/.test(value['token']) ||
    (value['environment'] !== 'production' && value['environment'] !== 'sandbox') ||
    typeof value['pushPublicKey'] !== 'string' ||
    value['pushPublicKey'].length !== 87 ||
    typeof value['keyVersion'] !== 'number' ||
    !Number.isSafeInteger(value['keyVersion']) ||
    value['keyVersion'] < 1
  )
    throw new Error('INVALID_SUBSCRIPTION');
  const point = relayV2.fromB64u(value['pushPublicKey']);
  if (point.length !== 65 || point[0] !== 4) throw new Error('INVALID_SUBSCRIPTION');
  // Validate stored points synchronously too: read/decision helpers run under
  // the authority lock, where an async WebCrypto import cannot be awaited.
  ECDH.convertKey(point, 'prime256v1');
  const given = value['pushPrefs'];
  if (
    given !== undefined &&
    (!record(given) ||
      Object.keys(given).some((key) => !PREFS.includes(key as (typeof PREFS)[number])) ||
      PREFS.some((key) => key in given && typeof given[key] !== 'boolean'))
  )
    throw new Error('INVALID_SUBSCRIPTION');
  const pushPrefs = {
    questions: record(given) && 'questions' in given ? (given['questions'] as boolean) : true,
    turnComplete:
      record(given) && 'turnComplete' in given ? (given['turnComplete'] as boolean) : true,
    harnessDenied:
      record(given) && 'harnessDenied' in given ? (given['harnessDenied'] as boolean) : true,
    turnFailed: record(given) && 'turnFailed' in given ? (given['turnFailed'] as boolean) : true,
    ...(record(given) &&
      typeof given['usageWarning'] === 'boolean' && { usageWarning: given['usageWarning'] }),
  };
  return Object.freeze({
    token: value['token'],
    environment: value['environment'],
    pushPublicKey: value['pushPublicKey'],
    keyVersion: value['keyVersion'],
    pushPrefs: Object.freeze(pushPrefs),
  });
}

const WARNING_PREFERENCES = 'secure_push_usage_warning.json';

// The sidecar grants authority only for this new kind. Missing or invalid data leaves
// the device opted out and still allows the four established notification kinds.
function readUsageWarningPreferences(directory: string): Map<string, boolean> {
  try {
    const fd = fs.openSync(
      path.join(directory, WARNING_PREFERENCES),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd);
      const limit = 16 * 1024;
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > limit
      )
        return new Map();
      const bytes = Buffer.alloc(limit + 1);
      const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (size > limit || size !== stat.size) return new Map();
      const value: unknown = JSON.parse(bytes.subarray(0, size).toString('utf8'));
      if (
        !record(value) ||
        Object.keys(value).length !== 2 ||
        value['version'] !== 1 ||
        !record(value['subscriptions'])
      )
        return new Map();
      const entries = Object.entries(value['subscriptions']);
      if (
        entries.length > 128 ||
        entries.some(([epoch, flag]) => !isAuthorityEpoch(epoch) || typeof flag !== 'boolean')
      ) {
        return new Map();
      }
      return new Map(entries as [string, boolean][]);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return new Map();
  }
}

export function readSecurePushSubscriptions(directory: string): StoredSecurePushSubscription[] {
  let value: unknown;
  try {
    const file = path.join(directory, 'secure_push_subscriptions.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024)
      throw new Error('bounds');
    const bytes = fs.readFileSync(file);
    if (bytes.length > 128 * 1024) throw new Error('bounds');
    value = JSON.parse(bytes.toString('utf8'));
    if (
      !record(value) ||
      Object.keys(value).sort().join(',') !== 'subscriptions,version' ||
      value['version'] !== 1 ||
      !Array.isArray(value['subscriptions']) ||
      value['subscriptions'].length > 64
    )
      throw new Error('format');
    const preferences = readUsageWarningPreferences(directory);
    const seen = new Set<string>();
    const subscriptions: StoredSecurePushSubscription[] = [];
    for (const item of value['subscriptions']) {
      if (
        !record(item) ||
        Object.keys(item)
          .filter((key) => key !== 'lastSeenAt' && key !== 'leaseExpired')
          .sort()
          .join(',') !== STORED ||
        ('lastSeenAt' in item &&
          (typeof item['lastSeenAt'] !== 'number' ||
            !Number.isSafeInteger(item['lastSeenAt']) ||
            item['lastSeenAt'] < 0)) ||
        ('leaseExpired' in item && item['leaseExpired'] !== true) ||
        typeof item['publicKey'] !== 'string' ||
        typeof item['fingerprint'] !== 'string' ||
        !isAuthorityEpoch(item['authorizationEpoch']) ||
        !isAuthorityEpoch(item['enrollmentEpoch']) ||
        !isAuthorityEpoch(item['subscriptionEpoch']) ||
        seen.has(item['publicKey'])
      )
        throw new Error('format');
      const publicKey = Buffer.from(item['publicKey'], 'base64');
      if (
        publicKey.length !== 32 ||
        publicKey.toString('base64') !== item['publicKey'] ||
        isSmallOrderPublicKey(publicKey) ||
        createHash('sha256').update(publicKey).digest('hex').slice(0, 16) !== item['fingerprint']
      )
        throw new Error('format');
      const registration = normalizeSecureRegistration({
        token: item['token'],
        environment: item['environment'],
        pushPublicKey: item['pushPublicKey'],
        keyVersion: item['keyVersion'],
        pushPrefs: item['pushPrefs'],
      });
      if (
        !record(item['pushPrefs']) ||
        ![...OLD_PREFS].every((key) => Object.hasOwn(item['pushPrefs'] as object, key)) ||
        Object.keys(item['pushPrefs']).length > PREFS.length
      )
        throw new Error('format');
      seen.add(item['publicKey']);
      const usageWarning = preferences.get(item['subscriptionEpoch']);
      subscriptions.push({
        ...item,
        ...registration,
        ...(usageWarning !== undefined && {
          pushPrefs: { ...registration.pushPrefs, usageWarning },
        }),
      } as StoredSecurePushSubscription);
    }
    return subscriptions;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('SECURE_PUSH_STORE_ERROR');
  }
}
export function writeSecurePushSubscriptions(
  directory: string,
  subscriptions: readonly StoredSecurePushSubscription[],
): void {
  try {
    // Write the sidecar first. Keep the previously referenced epochs through the
    // commit so a failed base-file write cannot change an existing subscription.
    // A successful base-file write makes only its own epochs visible to readers.
    const before = readSecurePushSubscriptions(directory);
    const staged = new Map<string, boolean>();
    for (const row of [...before, ...subscriptions]) {
      const flag = row.pushPrefs.usageWarning;
      if (typeof flag === 'boolean') staged.set(row.subscriptionEpoch, flag);
    }
    const current = readUsageWarningPreferences(directory);
    if (
      current.size !== staged.size ||
      [...staged].some(([epoch, flag]) => current.get(epoch) !== flag)
    ) {
      writeRestrictedJson(path.join(directory, WARNING_PREFERENCES), {
        version: 1,
        subscriptions: Object.fromEntries(staged),
      });
    }
    const rows = subscriptions.map((row) => {
      const { usageWarning: _usageWarning, ...pushPrefs } = row.pushPrefs;
      return { ...row, pushPrefs };
    });
    writeRestrictedJson(path.join(directory, 'secure_push_subscriptions.json'), {
      version: 1,
      subscriptions: rows,
    });
  } catch {
    throw new Error('SECURE_PUSH_STORE_ERROR');
  }
}

/** Grant removal is durable FIRST; this helper never acquires a nested lock. */
export function purgeSecurePushSubscriptionsLocked(
  directory: string,
  publicKeys: readonly string[],
): void {
  const subscriptions = readSecurePushSubscriptions(directory);
  const kept = subscriptions.filter((entry) => !publicKeys.includes(entry.publicKey));
  if (kept.length !== subscriptions.length) writeSecurePushSubscriptions(directory, kept);
}
