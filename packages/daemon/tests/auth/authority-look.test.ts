import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { NotificationDeviceStore } from '../../src/remote/notification-device-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { grantLockProcess, revokeGrantInProcess } from '../helpers/grant-lock-process.ts';

const trustModule = new URL('../../src/auth/identity-store.ts', import.meta.url).href;
const relayModule = new URL('../../src/remote/relay-device-store.ts', import.meta.url).href;
const lockModule = new URL('../../src/storage/interprocess-file-lock.ts', import.meta.url).href;
const notificationModule = new URL('../../src/storage/notification-enrollments.ts', import.meta.url)
  .href;
const relayStoreModule = new URL('../../src/storage/relay-enrollments.ts', import.meta.url).href;

const replace = `
  import { IdentityStore } from ${JSON.stringify(trustModule)};
  import { withInterprocessFileLock } from ${JSON.stringify(lockModule)};
  import { readRelayEnrollments, writeRelayEnrollments } from ${JSON.stringify(relayStoreModule)};
  import { readNotificationEnrollments, writeNotificationEnrollments } from ${JSON.stringify(notificationModule)};
  import { join } from 'node:path';
  const [home, fingerprint, repetitions] = process.argv.slice(1);
  const trust = new IdentityStore(home);
  const full = readRelayEnrollments(home);
  const notifications = readNotificationEnrollments(home);
  for (let cycle = 0; cycle < Number(repetitions); cycle++) {
    trust.touchAuthorizedKey(fingerprint);
    withInterprocessFileLock(join(home, 'authorized_keys.json'), () => {
      writeRelayEnrollments(home, full);
      writeNotificationEnrollments(home, notifications);
    });
    if (cycle === 0) process.send('started');
  }
`;

test('atomic writer replacements preserve captured authority and never revive old generations', async () => {
  const home = mkdtempSync(join(tmpdir(), 'remi-look-race-'));
  const trust = new IdentityStore(home);
  const full = new RelayDeviceStore(home, trust);
  const notifications = new NotificationDeviceStore(home, trust);
  const store = new SecurePushStore(home, trust);
  const children: Bun.Subprocess[] = [];
  try {
    const device = await createIdentity();
    const notification = await createIdentity();
    await trust.addAuthorizedKey(device.publicKey, 'owned full');
    await trust.addAuthorizedKey(notification.publicKey, 'owned notification');
    await full.add(device.publicKey, 'first full');
    const retired = store.captureAuthority(device.publicKey);
    if (!retired) throw new Error('Missing first full authority');
    const changeGrant = `
      import { IdentityStore } from ${JSON.stringify(trustModule)};
      import { RelayDeviceStore } from ${JSON.stringify(relayModule)};
      const [home, fingerprint, key] = process.argv.slice(1);
      const trust = new IdentityStore(home);
      if (!trust.removeAuthorizedKey(fingerprint)) throw new Error('Grant was missing');
      await trust.addAuthorizedKey(key, 'owned regrant');
      await new RelayDeviceStore(home, trust).add(key, 'second full');
    `;
    const regrant = Bun.spawn(
      [process.execPath, '-e', changeGrant, home, device.fingerprint, device.publicKey],
      { stderr: 'inherit' },
    );
    children.push(regrant);
    expect(await regrant.exited).toBe(0);
    const current = store.captureAuthority(device.publicKey);
    const epoch = trust.captureAuthorizationEpoch(notification.publicKey);
    if (!current || !epoch) throw new Error('Missing captured grant');
    await notifications.add(notification.publicKey, epoch, 'owned notifications');
    const notificationAuthority = store.captureAuthority(notification.publicKey);
    if (!notificationAuthority) throw new Error('Missing notification authority');
    expect(current.authorizationEpoch).not.toBe(retired.authorizationEpoch);
    expect(current.enrollmentEpoch).not.toBe(retired.enrollmentEpoch);
    const firstWrite = Promise.withResolvers<void>();
    const writer = Bun.spawn([process.execPath, '-e', replace, home, device.fingerprint, '2000'], {
      stderr: 'inherit',
      ipc(message) {
        if (message === 'started') firstWrite.resolve();
      },
    });
    children.push(writer);
    await Promise.race([
      firstWrite.promise,
      writer.exited.then((code) => {
        throw new Error(`Writer exited before first replacement (${code})`);
      }),
    ]);
    let looks = 0;
    let notificationLooks = 0;
    do {
      // Yield field measurements and child exit between bounded read batches.
      for (let n = 0; n < 20; n++) {
        if (store.checkAuthority(current, 'full') !== 'current')
          throw new Error('Lost full authority');
        if (store.checkAuthority(retired, 'full') !== 'revoked')
          throw new Error('Revived retired full authority');
        const verdict = store.checkAuthority(notificationAuthority, 'notification');
        if (verdict !== 'current' && verdict !== 'busy')
          throw new Error(`Wrong notification verdict: ${verdict}`);
        if (verdict === 'current') notificationLooks++;
        looks++;
      }
      await Bun.sleep(0);
    } while (writer.exitCode === null || looks < 2000);
    expect(await writer.exited).toBe(0);
    expect(notificationLooks).toBeGreaterThan(0);
    console.log(
      `Authority replacement: 2000 writes per file, ${looks} read rounds, ${notificationLooks} confirmed notification reads`,
    );
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

test('full grant and enrollment checks stay available while a different process holds the lock', async () => {
  const home = mkdtempSync(join(tmpdir(), 'remi-grant-look-'));
  const holder = await grantLockProcess(home);
  try {
    const device = await createIdentity();
    const trust = new IdentityStore(home);
    await trust.addAuthorizedKey(device.publicKey, 'owned');
    await new RelayDeviceStore(home, trust).add(device.publicKey, 'owned');
    const store = new SecurePushStore(home, trust);
    const authority = store.captureAuthority(device.publicKey);
    if (!authority) throw new Error('Missing full authority');
    await holder.lock();
    expect(trust.readAuthorizationEpoch(device.publicKey)).toBe(authority.authorizationEpoch);
    expect(store.checkAuthority(authority, 'full')).toBe('current');
    expect(store.checkAuthority(authority, 'notification')).toBe('busy');
    await holder.release();
    const enrollments = join(home, 'relay_devices.json');
    writeFileSync(enrollments, 'unreadable fixture');
    expect(store.checkAuthority(authority, 'full')).toBe('unreadable');
    revokeGrantInProcess(trust, device.fingerprint);
    expect(store.checkAuthority(authority, 'full')).toBe('revoked');
  } finally {
    await holder.close();
    rmSync(home, { recursive: true, force: true });
  }
});
