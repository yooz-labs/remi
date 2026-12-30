import { expect, test } from 'bun:test';
import {
  isProtectedDirectTerminalPeer,
  isProtectedDirectTerminalTransport,
  isTailscaleAddress,
} from '../../src/server/peer-helpers.ts';

const tailscale = [
  '100.64.0.0',
  '100.127.255.255',
  '::ffff:100.64.1.2',
  '::ffff:6440:102',
  '0:0:0:0:0:ffff:647f:ffff',
  'fd7a:115c:a1e0::1',
  'fd7a:115c:a1e0:1234::5',
  '  [FD7A:115C:A1E0::5%utun0]  ',
  'fd7a:115c:a1e0::192.0.2.1',
];
const loopback = ['127.0.0.1', '127.255.255.255', '::1', '[::ffff:127.0.0.1]', '::ffff:7f00:1'];
const unprotected = [
  null,
  undefined,
  '',
  'localhost',
  'nas.example.ts.net',
  '100.63.255.255',
  '100.128.0.0',
  '100.64.1.256',
  '100.064.1.2',
  '100.64.1',
  '100.64.1.2.example',
  '::ffff:100.128.0.1',
  '::ffff:6480:1',
  '::ffff:100.64.01.2',
  '::ffff:6440:0:1',
  '0:0:0:0:ffff:6440:0:1',
  '::ffff:6440:0:0:1',
  '::ffff:6440:1:2:3',
  '::ffff:6440',
  '::ffff:7f00:0:1',
  '0:0:0:ffff:7f00:0:0:1',
  '::ffff:7f00:0:0:1',
  '::ffff:7f00',
  '100.64.1.2%foo:bar',
  '[100.64.1.2%a:b]',
  '127.0.0.1%a:b',
  '[127.0.0.1%a:b]',
  '[127.0.0.1]',
  'fd7a:115c:a1e0::1%',
  'fd7a:115c:a1e0::1%en0%en1',
  '::100.64.1.2',
  'fd7a:115c:a1e1::1',
  'fd7a:115c::1',
  'fd7a:115c:a1e0::5::1',
  '[fd7a:115c:a1e0::1]:8765',
  '192.168.1.10',
  '192.168.1.20',
  '10.0.0.1',
  '172.16.0.1',
  '169.254.1.1',
  'fe80::1%en0',
  '8.8.8.8',
  '2001:4860:4860::8888',
  '127.0.0.256',
  '127.0.0.01',
  '127.1',
  '127junk.0.0.1',
];

test.each(tailscale)('recognizes Tailscale literal %s for Terminal view', (ip) => {
  expect(isTailscaleAddress(ip)).toBe(true);
  expect(isProtectedDirectTerminalPeer(ip)).toBe(true);
});

test.each(loopback)('recognizes loopback literal %s for Terminal view', (ip) => {
  expect(isTailscaleAddress(ip)).toBe(false);
  expect(isProtectedDirectTerminalPeer(ip)).toBe(true);
});

test.each(unprotected)('rejects unprotected or invalid peer %s for plain Terminal view', (ip) => {
  expect(isTailscaleAddress(ip)).toBe(false);
  expect(isProtectedDirectTerminalPeer(ip)).toBe(false);
  expect(
    isProtectedDirectTerminalTransport({
      connectionListenerTransport: 'public-plain',
      connectionPeerAddress: ip ?? null,
    }),
  ).toBe(false);
});

test('Terminal view keeps public TLS eligible and excludes private control', () => {
  const connectionPeerAddress = '127.0.0.1';
  expect(
    isProtectedDirectTerminalTransport({
      connectionListenerTransport: 'private-control',
      connectionPeerAddress,
    }),
  ).toBe(false);
  expect(
    isProtectedDirectTerminalTransport({
      connectionListenerTransport: 'public-tls',
      connectionPeerAddress: '192.168.1.20',
    }),
  ).toBe(true);
});
