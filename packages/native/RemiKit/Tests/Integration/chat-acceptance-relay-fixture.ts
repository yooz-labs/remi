/** Swift drives a real sessionless relay connection to this owned CLI hub and Claude daemon. */
import { relayChatAcceptanceFixture } from '../../../../daemon/tests/helpers/relay-chat-acceptance-fixture.ts';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const lifecycle = createFixtureLifecycle();
const publicKey = process.argv[2];
if (!publicKey) throw new Error('Owned public identity required');
console.log = (...args) => console.error(...args);
const fixture = await relayChatAcceptanceFixture([publicKey]);
lifecycle.addCleanup(() => fixture.close());
const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
try {
  out({
    kind: 'ready',
    relayURL: fixture.relayURL,
    machinePublicKey: fixture.machinePublicKey,
    sessionID: fixture.capable.sessionId,
  });
  for await (const line of lifecycle.lines) {
    if (line === 'stop') break;
    if (line === 'legacy') {
      await fixture.restartLegacy();
      out({ kind: 'legacy' });
      continue;
    }
    const command = JSON.parse(line) as { kind: 'input' | 'accept'; text: string };
    await fixture.awaitInput(command.text);
    if (command.kind === 'accept') await fixture.submitPrompt(command.text);
    out({ kind: command.kind });
  }
} finally {
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
