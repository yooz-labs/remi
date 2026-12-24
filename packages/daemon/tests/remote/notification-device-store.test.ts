import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity, relayV2 } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { NotificationDeviceStore } from '../../src/remote/notification-device-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';

let directory: string;
let trust: IdentityStore;
let store: NotificationDeviceStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'remi-notification-scope-'));
  trust = new IdentityStore(directory);
  store = new NotificationDeviceStore(directory, trust);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function enrolled() {
  const identity = await createIdentity();
  await trust.addAuthorizedKey(identity.publicKey, 'owned notification device');
  const epoch = trust.captureAuthorizationEpoch(identity.publicKey);
  if (!epoch) throw new Error('OWNED_GRANT_MISSING');
  const row = await store.add(identity.publicKey, epoch, 'owned notification device');
  return { identity, epoch, row };
}

test('notification enrollment is idempotent and invisible to every legacy full-relay reader', async () => {
  const { identity, epoch, row } = await enrolled();
  expect(await store.add(identity.publicKey, epoch, 'owned notification device')).toEqual(row);
  expect(store.list()).toEqual([row]);
  expect(store.isEnrolled(identity.publicKey)).toBe(true);
  expect(new RelayDeviceStore(directory, trust).isEnrolled(identity.publicKey)).toBe(false);
  expect(existsSync(join(directory, 'relay_devices.json'))).toBe(false);
  expect(existsSync(join(directory, 'secure_push_activation.json'))).toBe(true);
  expect(statSync(join(directory, 'notification_devices.json')).mode & 0o777).toBe(0o600);
});

test('a direct grant is necessary but insufficient, and a regrant cannot revive the old scope', async () => {
  const identity = await createIdentity();
  await expect(store.add(identity.publicKey, 'missing', 'owned')).rejects.toThrow(
    'NOTIFICATION_NOT_AUTHORIZED',
  );
  expect(existsSync(join(directory, 'notification_devices.json'))).toBe(false);
  const { identity: granted, epoch, row } = await enrolled();
  expect(trust.removeAuthorizedKey(granted.fingerprint)).toBe(true);
  expect(store.isEnrolled(granted.publicKey)).toBe(false);
  await trust.addAuthorizedKey(granted.publicKey, 'new grant');
  expect(store.isEnrolled(granted.publicKey)).toBe(false);
  await expect(store.add(granted.publicKey, epoch, 'old request')).rejects.toThrow(
    'NOTIFICATION_NOT_AUTHORIZED',
  );
  const current = trust.captureAuthorizationEpoch(granted.publicKey);
  if (!current) throw new Error('OWNED_GRANT_MISSING');
  expect((await store.add(granted.publicKey, current, 'new request')).enrollmentEpoch).not.toBe(
    row.enrollmentEpoch,
  );
});

test('secure subscription capture and final rechecks retain notification scope epochs', async () => {
  const { identity, row } = await enrolled();
  const subscriptions = new SecurePushStore(directory, trust);
  const authority = subscriptions.captureAuthority(identity.publicKey);
  if (!authority) throw new Error('OWNED_NOTIFICATION_AUTHORITY_MISSING');
  expect(authority.enrollmentEpoch).toBe(row.enrollmentEpoch);
  const pair = await relayV2.generateEcPair();
  expect(
    await subscriptions.register(authority, {
      token: 'ab'.repeat(32),
      environment: 'sandbox',
      pushPublicKey: relayV2.b64u(pair.publicKey),
      keyVersion: 1,
    }),
  ).toEqual({ success: true, keyVersion: 1 });
  const snapshot = subscriptions.listCurrent()[0];
  if (!snapshot) throw new Error('OWNED_SUBSCRIPTION_MISSING');
  expect(subscriptions.withCurrentSubscription(snapshot, () => 'current')).toBe('current');
  store.remove(identity.fingerprint);
  expect(subscriptions.checkAuthority(authority, 'notification')).toBe('revoked');
  expect(subscriptions.withCurrentSubscription(snapshot, () => 'must not run')).toBeNull();
});

test('upgrading to full relay enrollment retires a captured notification channel authority', async () => {
  const { identity } = await enrolled();
  const subscriptions = new SecurePushStore(directory, trust);
  const notification = subscriptions.captureAuthority(identity.publicKey);
  if (!notification) throw new Error('OWNED_NOTIFICATION_AUTHORITY_MISSING');
  await new RelayDeviceStore(directory, trust).add(identity.publicKey, 'explicit full enrollment');
  expect(subscriptions.checkAuthority(notification, 'notification')).toBe('revoked');
  expect(subscriptions.captureAuthority(identity.publicKey)?.enrollmentEpoch).not.toBe(
    notification.enrollmentEpoch,
  );
});

test('removing a full enrollment exposes the same notification authority', async () => {
  const { identity } = await enrolled();
  const subscriptions = new SecurePushStore(directory, trust);
  const relay = new RelayDeviceStore(directory, trust);
  const authority = subscriptions.captureAuthority(identity.publicKey);
  if (!authority) throw new Error('OWNED_NOTIFICATION_AUTHORITY_MISSING');
  expect(subscriptions.checkAuthority(authority, 'notification')).toBe('current');
  await relay.add(identity.publicKey, 'full enrollment');
  expect(subscriptions.checkAuthority(authority, 'notification')).toBe('revoked');
  relay.remove(identity.fingerprint);
  expect(subscriptions.checkAuthority(authority, 'notification')).toBe('current');
  expect(subscriptions.captureAuthority(identity.publicKey)).toEqual(authority);
  store.remove(identity.fingerprint);
  expect(subscriptions.checkAuthority(authority, 'notification')).toBe('revoked');
});

test('malformed notification storage refuses with a fixed class and no parser text', async () => {
  const { identity } = await enrolled();
  writeFileSync(join(directory, 'notification_devices.json'), 'PRIVATE_PARSER_SENTINEL');
  expect(() => store.isEnrolled(identity.publicKey)).toThrow('NOTIFICATION_STORAGE_ERROR');
  expect(() => new SecurePushStore(directory, trust).captureAuthority(identity.publicKey)).toThrow(
    'NOTIFICATION_STORAGE_ERROR',
  );
});

test('revoked notification generations do not consume the next pairing budget', async () => {
  const old = await enrolled();
  trust.removeAuthorizedKey(old.identity.fingerprint);
  const fresh = await enrolled();
  const rows = JSON.parse(readFileSync(join(directory, 'notification_devices.json'), 'utf8'));
  expect(rows).toHaveLength(1);
  expect(rows[0].publicKey).toBe(fresh.identity.publicKey);
});

test('notification store faults retain key floors without blocking full relay push recipients', async () => {
  const notification = await enrolled();
  const subscriptions = new SecurePushStore(directory, trust);
  const capture = subscriptions.captureAuthority(notification.identity.publicKey);
  if (!capture) throw new Error('OWNED_NOTIFICATION_AUTHORITY_MISSING');
  const key = await relayV2.generateEcPair();
  const registration = {
    token: 'ab'.repeat(32),
    environment: 'sandbox' as const,
    pushPublicKey: relayV2.b64u(key.publicKey),
    keyVersion: 1,
  };
  expect(await subscriptions.register(capture, registration)).toMatchObject({ success: true });
  const full = await createIdentity();
  await trust.addAuthorizedKey(full.publicKey, 'owned full recipient');
  await new RelayDeviceStore(directory, trust).add(full.publicKey, 'owned full recipient');
  const authority = subscriptions.captureAuthority(full.publicKey);
  if (!authority) throw new Error('OWNED_FULL_AUTHORITY_MISSING');
  expect(await subscriptions.register(authority, registration)).toMatchObject({ success: true });
  writeFileSync(join(directory, 'notification_devices.json'), 'PRIVATE_PARSER_SENTINEL');
  expect(subscriptions.listCurrent().map((row) => row.publicKey)).toEqual([full.publicKey]);
  const retained = JSON.parse(
    readFileSync(join(directory, 'secure_push_subscriptions.json'), 'utf8'),
  ).subscriptions;
  expect(retained).toHaveLength(2);
  expect(
    retained.find((row: { publicKey: string }) => row.publicKey === notification.identity.publicKey)
      .keyVersion,
  ).toBe(1);
});

test('an enrollment fault cannot hide expiry and revive it after repair or a longer lease', async () => {
  const { identity } = await enrolled();
  const subscriptions = new SecurePushStore(directory, trust, 64, { leaseMs: 1000 });
  const authority = subscriptions.captureAuthority(identity.publicKey);
  if (!authority) throw new Error('OWNED_NOTIFICATION_AUTHORITY_MISSING');
  const pair = await relayV2.generateEcPair();
  expect(
    await subscriptions.register(authority, {
      token: 'ab'.repeat(32),
      environment: 'sandbox',
      pushPublicKey: relayV2.b64u(pair.publicKey),
      keyVersion: 1,
    }),
  ).toMatchObject({ success: true });
  const file = join(directory, 'secure_push_subscriptions.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.subscriptions[0].lastSeenAt = Date.now() - 2000;
  writeFileSync(file, JSON.stringify(stored));
  const enrollmentFile = join(directory, 'notification_devices.json');
  const originalEnrollment = readFileSync(enrollmentFile, 'utf8');
  writeFileSync(enrollmentFile, 'PRIVATE_PARSER_SENTINEL');
  expect(subscriptions.listCurrent()).toEqual([]);
  expect(JSON.parse(readFileSync(file, 'utf8')).subscriptions[0].leaseExpired).toBe(true);
  writeFileSync(enrollmentFile, originalEnrollment);
  expect(
    new SecurePushStore(directory, trust, 64, { leaseMs: 30 * 24 * 60 * 60 * 1000 }).listCurrent(),
  ).toEqual([]);
});
