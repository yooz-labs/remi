/**
 * Pure template builders for the login-service install paths (`remi
 * --install`): the macOS LaunchAgent plist and the Linux systemd user unit.
 *
 * Extracted from cli.ts so the generated content is unit-testable without
 * touching launchctl/systemctl (#542 review).
 */

import path from 'node:path';

/**
 * Where `remi --install` writes the LaunchAgent plist, and where the
 * autostart-state detector (#788) checks for it. Single source of truth so
 * the two never drift.
 */
export function launchAgentPath(home: string): string {
  return path.join(home, 'Library', 'LaunchAgents', 'com.yooz.remi.plist');
}

/**
 * Where `remi --install` writes the systemd user unit, and where the
 * autostart-state detector (#788) checks for it.
 */
export function systemdUnitPath(home: string): string {
  return path.join(home, '.config', 'systemd', 'user', 'remi.service');
}

/**
 * LaunchAgent plist running the session-less hub.
 *
 * The service runs `remi serve` (session-less hub, #542) — never a session
 * daemon: under launchd cwd is `/`, and the old `--daemon` form spawned a
 * junk Claude session there at every login.
 *
 * KeepAlive.SuccessfulExit=false (not a bare `true`): a clean exit
 * (`remi stop`, SIGTERM) must STAY stopped; only a crash exit(1) (process
 * guards, #534) gets restarted. A bare `true` resurrects a deliberately
 * stopped hub.
 */
export function buildLaunchAgentPlist(binaryPath: string, home: string): string {
  const template = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.yooz.remi</string>
    <key>ProgramArguments</key>
    <array>
        <string>__REMI_BINARY__</string>
        <string>serve</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>__HOME__/.remi/remi-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>__HOME__/.remi/remi-stderr.log</string>
</dict>
</plist>`;
  return template.replace(/__REMI_BINARY__/g, binaryPath).replace(/__HOME__/g, home);
}

/**
 * systemd user unit running the session-less hub.
 *
 * `serve` (session-less hub), same rationale as the LaunchAgent.
 * Restart=on-failure already matches the crash-only restart policy.
 */
export function buildSystemdUnit(binaryPath: string): string {
  return `[Unit]
Description=Remi - Claude Code Monitor
After=network.target

[Service]
Type=simple
ExecStart=${binaryPath} serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target`;
}

/** System service for a dedicated Linux hub account. Keep the deploy asset in sync. */
export function buildHeadlessSystemdUnit({
  binaryPath = '/usr/local/bin/remi',
}: { readonly binaryPath?: string } = {}): string {
  // ExecStart interprets systemd specifiers and quoting even without a shell.
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(binaryPath) || binaryPath.split('/').includes('..')) {
    throw new Error('Expected an absolute, unquoted remi binary path.');
  }
  return `[Unit]
Description=Remi headless hub
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=remi
Group=remi
WorkingDirectory=/var/lib/remi
Environment=HOME=/var/lib/remi
Environment=REMI_HOME=/var/lib/remi/.remi
ExecStart=${binaryPath} serve --headless
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ReadWritePaths=/var/lib/remi
UMask=0077
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}
