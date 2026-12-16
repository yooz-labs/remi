#!/usr/bin/env bun
// #1170: dispatch owned decoder children before any CLI/home/config imports.
if (process.argv[2] === '--internal-image-worker') {
  const mediaType = process.argv[3];
  if (process.argv.length !== 4 || (mediaType !== 'image/png' && mediaType !== 'image/jpeg')) {
    console.log('{"kind":"refused"}');
    process.exit(1);
  }
  const { decodeWorker } = await import('./tunnel/image-worker');
  await decodeWorker(mediaType);
} else if (process.argv[2] === '--internal-mcp-stdio') {
  // M1: the interactive-subagents MCP shim, started by an enrolled parent's harness.
  const { runMcpShim } = await import('./mcp/stdio-shim');
  process.exitCode = await runMcpShim(process.argv.slice(3), '1');
} else if (process.argv[2] === 'subagents') {
  // M1: the owner's local control of interactive subagents, over the hub's private socket.
  const { runSubagentsCommand } = await import('./mcp/owner-command');
  const { remiHome } = await import('./config/remi-home');
  process.exitCode = await runSubagentsCommand(process.argv.slice(3), {
    remiHome: remiHome(),
    cwd: process.cwd(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} else if (process.argv[2] === '--internal-browser-link') {
  const { runBrowserLinkCommand } = await import('./tunnel/browser-link-command');
  process.exitCode = await runBrowserLinkCommand(process.argv.slice(3));
} else {
  // Only the first operand selects internal mode; words after -- stay CLI arguments.
  await import('./cli');
}

export {};
