# Run a headless Remi hub on AWS

`remi serve --headless` runs the foreground hub on Linux x86_64 or ARM64.
It starts with no session of its own and can launch interactive Claude, Codex and Agy sessions when their CLIs and account configurations are available to the hub user.
Install those separately under the dedicated service account or in a derived container image.
Keep its writable project directories under `/var/lib/remi`, or allow specific additional directories with a systemd drop-in.
The headless hub suppresses mDNS and desktop settings.

The default listener is `127.0.0.1`, with Ed25519 authentication required by default.
Keep `[auth] enabled = "auto"` or use `--auth`.
A headless hub with authentication disabled refuses a non-loopback bind before port selection and exits with status 2.

## EC2 with systemd

Build the binary for the instance architecture from the repository root with `bun run build:linux-arm64` or `bun run build:linux-x64`.
Copy the matching artifact and the deployment unit to the instance.
For manual setup on a systemd host, run the following from a directory containing the artifacts, adjusting the binary filename for x86_64.

```sh
sudo groupadd --system remi
sudo useradd --system --gid remi --home-dir /var/lib/remi --shell /usr/sbin/nologin remi
sudo install -d -o remi -g remi -m 0700 /var/lib/remi /var/lib/remi/.remi
sudo install -m 0755 remi-linux-arm64 /usr/local/bin/remi
sudo install -m 0644 remi-hub.service /etc/systemd/system/remi-hub.service
sudo systemctl daemon-reload
sudo systemctl enable --now remi-hub.service
sudo journalctl -u remi-hub.service -n 30
curl --fail http://127.0.0.1:18765/healthz
```

Use the port shown in the startup banner if the hub selected another port.
For a fixed probe port, set `Environment=REMI_PORT=18765` in a systemd drop-in.
Set the service's `PATH` there if the harness binaries live outside the default search path.
The unit protects the system filesystem and allows writes under `/var/lib/remi` with a private temporary directory.

For fleet bootstrap, stage the binary at `/usr/local/bin/remi` and the repository's unit at `/usr/local/share/remi/remi-hub.service` in an AMI before starting Remi.
Use [cloud-init.yaml](../deploy/aws-hub/cloud-init.yaml) as instance user data after replacing its placeholder with a verified device public key.
Add one public-only export per device under `/etc/remi/devices/`, owned by `root:remi` with mode `0640`.
Never place a private key in that directory.
Cloud-init provisions the keys under the service UID before enabling the unit.
The hub generates a machine identity on first start. Persist its state for the lifetime of that hub and initialize fresh state for each new machine.

## Authorize a device over SSH or SSM

Run the approval commands in an SSH or Systems Manager Session Manager shell on the EC2 host as the same UID and with the same `REMI_HOME` as the hub.
Pre-authorize a device by copying its `remi export-key --public-only` output or the app's public export to the host and importing it.

```sh
sudo -u remi env HOME=/var/lib/remi REMI_HOME=/var/lib/remi/.remi \
  /usr/local/bin/remi authorize /etc/remi/devices/work-device.json --label 'Work device'
```

For manual approval, let the device attempt its first connection, compare its full fingerprint with `remi keys`, then run `remi authorize <fingerprint> --label 'Work device'` in the same service-user context.
Reconnect with a fresh socket.
Compare the machine fingerprint in the service logs with the fingerprint shown by the client.
See [device provisioning](PROVISIONING.md) for public export format, rotation and revocation.

## Choose a transport

- **Direct WSS.** Use an explicit bind on a reachable private interface, configure the daemon's certificate and key, and connect using the DNS name on the certificate.
  Allow only intended clients and health-check sources in network policy.
  A directly attached session uses its own listener, so clients need a route to the session ports as well as the hub port.
  See [direct TLS setup](DIRECT-TLS.md) for same-machine control and certificate configuration.
  Avoid `tailscale serve` and other same-host reverse proxies for direct access (#873).
  They hide the client's source address behind a local connection.
  Never combine `--no-auth` with a reverse proxy.
- **Relay v2.** Relay is off by default, and this repository's v2 Worker has yet to be deployed.
  To opt in, keep the loopback bind, set `network.signaling_url` to a verified, compatible v2 Worker you have deployed, and pass `--relay` or set `[network] relay = true`.
  The hub needs outbound TLS access to that Worker.
  Enroll the device for relay using the hub and `remi pair --relay` in the service-user context where supported.
  The public-key authorization steps above apply to direct device admission. Relay enrollment uses its own grant.
  The startup banner reports the relay setting. Confirm the actual deployment and client enrollment separately.
- **SSH tunnel.** Keep the loopback bind and forward the hub and required session ports through SSH for direct access.
  Keep Ed25519 authentication enabled on the tunnel route.

## ECS or a standalone container

Build from the repository root with `docker build -f deploy/aws-hub/Dockerfile -t remi-hub .`.
The image contains Remi and basic runtime utilities. It runs as UID/GID 10001.
Use a volume writable by that UID at `/var/lib/remi` for identity, grants and session state.
Give each hub its own state volume and keep a single running writer for that hub during replacement.
Provision public keys against that same volume before startup or authorize them inside the running container as the service user.
For the mount below, stage a verified public-only export in a directory readable by container UID/GID 10001.

```sh
docker volume create remi-hub-state
docker run --rm -v remi-hub-state:/var/lib/remi \
  -v "$PWD/device-exports:/devices:ro" remi-hub \
  authorize /devices/work-device.json --label 'Work device'
docker run -d --name remi-hub -v remi-hub-state:/var/lib/remi remi-hub
docker exec remi-hub curl --fail http://127.0.0.1:18765/healthz
```

The default container command is `serve --headless`, with Relay v2 off and the HTTP listener bound to loopback by default.
To run a relay-only ECS task, set the task command to `["serve", "--headless", "--relay"]` and configure the verified Worker URL in the mounted config.
The task needs outbound access to that Worker and can run without a load balancer or an inbound port mapping.
Install the desired harness executables and dependencies in a derived image and persist each harness's user data where its CLI expects it.

The Docker check polls `http://127.0.0.1:${REMI_PORT}/healthz` inside the container.
For ECS, set a container health check such as `["CMD-SHELL", "curl -fsS --max-time 4 http://127.0.0.1:${REMI_PORT}/healthz || exit 1"]`.
If changing the hub port, set `REMI_PORT` to match.
If enabling daemon TLS for a direct task, override that probe to use HTTPS and validate the certificate with the matching DNS name and trust root.
For an ALB target group, use `GET /healthz`, matcher `200`, and the target's actual listener port and HTTP or HTTPS protocol.
The target must explicitly bind to an address reachable from the ALB and admit the ALB's health-check traffic.
An HTTPS listener terminates TLS at the ALB. An HTTP target group carries backend HTTP and WebSocket traffic in plaintext, including session data.
Use an HTTPS target group with daemon TLS to encrypt that hop. See [AWS target group routing configuration](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-target-groups.html#target-group-routing-configuration).
An ALB health check covers hub liveness. A working WSS deployment also needs reachable session listeners.

`GET /healthz` returns exactly `{"ok":true}` with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
`HEAD` returns the same status and headers with an empty body. Other methods get `405`, and hostile browser origins get `403`.
The hub listener also exposes `/health` and `/auth-info`, which report connection count and authentication metadata, respectively.
A passing probe establishes listener liveness. Check device admission, relay connectivity and harness launches separately.

## Secrets and isolation (#1252)

`child-env.ts` strips `REMI_PASSPHRASE`, `REMI_PUSH_SECRET`, and `TELEGRAM_BOT_TOKEN` from child PTY environments.
A same-UID Linux process can still inspect the daemon's `/proc/<pid>/environ` and argv.
Codex commands execute through its shared app-server, which retains its own startup environment.
Use a dedicated OS user, a container PID namespace, and mode `0600` secret files readable only by the hub UID.
Harnesses sharing that UID and namespace can still access its files and processes, including modifying `authorized_keys.json`.
Run only trusted harness workloads in that hub.
The hub auto-generates an unencrypted `identity.json` with mode `0600`.
To encrypt the identity at rest, use `remi keygen` with a passphrase before first startup and supply `REMI_PASSPHRASE` to unlock it in the headless service.
Setting the environment variable alone leaves an auto-generated identity unencrypted.
Keep secrets out of command-line arguments, image layers and cloud-init user data.
