FROM oven/bun:1.4.2 AS builder
WORKDIR /build

COPY package.json bun.lock tsconfig.json ./
COPY patches/ patches/
COPY packages/daemon/package.json packages/daemon/
COPY packages/shared/package.json packages/shared/
RUN bun install --frozen-lockfile --ignore-scripts

COPY packages/daemon/src/ packages/daemon/src/
COPY packages/shared/src/ packages/shared/src/
COPY scripts/third-party-notices.ts scripts/
RUN bun build --compile --outfile=/build/remi packages/daemon/src/entry.ts && \
    bun scripts/third-party-notices.ts --out /build/THIRD_PARTY_NOTICES

FROM debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates git curl && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 10001 remi && \
    useradd --uid 10001 --gid remi --create-home --home-dir /var/lib/remi --shell /bin/sh remi && \
    install -d -o remi -g remi -m 0700 /var/lib/remi /var/lib/remi/.remi

COPY --from=builder /build/remi /usr/local/bin/remi
COPY --from=builder /build/THIRD_PARTY_NOTICES /usr/share/doc/remi/
COPY packages/daemon/LICENSE packages/daemon/NOTICE /usr/share/doc/remi/
COPY packages/shared/LICENSE packages/shared/NOTICE /usr/share/doc/remi/shared/

ENV HOME=/var/lib/remi REMI_HOME=/var/lib/remi/.remi REMI_PORT=18765
WORKDIR /var/lib/remi
USER remi
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD curl --fail --silent --show-error --max-time 4 "http://127.0.0.1:${REMI_PORT}/healthz" || exit 1

ENTRYPOINT ["remi"]
CMD ["serve", "--headless", "--relay"]
