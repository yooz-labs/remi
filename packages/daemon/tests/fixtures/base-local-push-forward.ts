/** Frozen pre-P3B local body decoder from df1a8bd3. */
import type { SecurePushSnapshot } from '../../src/notifications/secure-push-store.ts';
import { isAuthorityEpoch } from '../../src/storage/authority-epoch.ts';
import { normalizeSecureRegistration } from './base-secure-subscriptions.ts';

type Submission = {
  v: 1;
  sessionId: string;
  runtimeInstance: string;
  pid: number;
  port: number;
  startedAt: string;
  snapshot: SecurePushSnapshot;
  submit: string;
};
export function decodeBaseLocalPush(text: string): Submission {
  const value = JSON.parse(text) as Record<string, unknown>;
  const keys = [
    'v',
    'sessionId',
    'runtimeInstance',
    'pid',
    'port',
    'startedAt',
    'snapshot',
    'submit',
  ];
  if (!value || Object.keys(value).length !== keys.length || keys.some((key) => !(key in value)))
    throw new Error('LOCAL_PUSH_INVALID');
  const { v, sessionId, runtimeInstance, pid, port, startedAt, snapshot, submit } = value;
  if (
    v !== 1 ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId.length > 200 ||
    !isAuthorityEpoch(runtimeInstance) ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof startedAt !== 'string' ||
    !Number.isFinite(Date.parse(startedAt)) ||
    typeof submit !== 'string' ||
    !snapshot ||
    typeof snapshot !== 'object' ||
    Array.isArray(snapshot)
  )
    throw new Error('LOCAL_PUSH_INVALID');
  const row = snapshot as Record<string, unknown>;
  const { publicKey, fingerprint, authorizationEpoch, enrollmentEpoch, subscriptionEpoch } = row;
  const allowed = [
    'publicKey',
    'fingerprint',
    'authorizationEpoch',
    'enrollmentEpoch',
    'subscriptionEpoch',
    'token',
    'environment',
    'pushPublicKey',
    'keyVersion',
    'pushPrefs',
  ];
  if (
    Object.keys(row).some((key) => !allowed.includes(key)) ||
    typeof publicKey !== 'string' ||
    Buffer.from(publicKey, 'base64').length !== 32 ||
    Buffer.from(publicKey, 'base64').toString('base64') !== publicKey ||
    typeof fingerprint !== 'string' ||
    !/^[0-9a-f]{16}$/.test(fingerprint) ||
    !isAuthorityEpoch(authorizationEpoch) ||
    !isAuthorityEpoch(enrollmentEpoch) ||
    !isAuthorityEpoch(subscriptionEpoch)
  )
    throw new Error('LOCAL_PUSH_INVALID');
  const { token, environment, pushPublicKey, keyVersion, pushPrefs } = row;
  const registration = normalizeSecureRegistration({
    token,
    environment,
    pushPublicKey,
    keyVersion,
    ...(pushPrefs === undefined ? {} : { pushPrefs }),
  });
  return {
    v,
    sessionId,
    runtimeInstance,
    pid,
    port,
    startedAt,
    submit,
    snapshot: Object.freeze({
      ...registration,
      publicKey,
      fingerprint,
      authorizationEpoch,
      enrollmentEpoch,
      subscriptionEpoch,
    }),
  };
}
