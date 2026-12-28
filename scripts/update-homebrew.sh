#!/bin/bash
set -euo pipefail

VERSION="${1:?Usage: update-homebrew.sh <version>}"

# Validate semver
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-.+)?$ ]]; then
  echo "Error: VERSION must be semver (e.g. 1.2.3), got: $VERSION" >&2
  exit 1
fi

fetch_sha256() {
  local platform="$1" url download_url sha attempt
  local empty_sha="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  url="https://registry.npmjs.org/@yooz-labs/remi-${platform}/-/remi-${platform}-${VERSION}.tgz"
  download_url="$url"

  for ((attempt = 1; attempt <= 5; attempt++)); do
    if sha=$(curl -sfL --max-time 60 -H 'Cache-Control: no-cache' "$download_url" | shasum -a 256 | cut -d' ' -f1) &&
      [[ "$sha" =~ ^[[:xdigit:]]{64}$ && "$sha" != "$empty_sha" ]]; then
      echo "  $platform: $sha" >&2
      printf '%s\n' "$sha"
      return 0
    fi
    if ((attempt < 5)); then
      echo "  $platform: attempt ${attempt}/5 failed, retrying in 5 seconds" >&2
      sleep 5
      download_url="${url}?cb=${attempt}-$(date +%s)"
    fi
  done

  echo "Error: Failed to fetch a non-empty tarball from $url after 5 attempts" >&2
  return 1
}

echo "==> Fetching SHA-256 hashes from npm registry..." >&2
DARWIN_ARM64_SHA=$(fetch_sha256 darwin-arm64)
LINUX_ARM64_SHA=$(fetch_sha256 linux-arm64)
LINUX_X64_SHA=$(fetch_sha256 linux-x64)

FORMULA="class Remi < Formula
  desc \"Remote monitor for Claude Code CLI sessions\"
  homepage \"https://github.com/yooz-labs/remi\"
  version \"${VERSION}\"
  license \"Apache-2.0\"

  on_macos do
    depends_on arch: :arm64
    url \"https://registry.npmjs.org/@yooz-labs/remi-darwin-arm64/-/remi-darwin-arm64-${VERSION}.tgz\"
    sha256 \"${DARWIN_ARM64_SHA}\"
  end

  on_linux do
    if Hardware::CPU.arm?
      url \"https://registry.npmjs.org/@yooz-labs/remi-linux-arm64/-/remi-linux-arm64-${VERSION}.tgz\"
      sha256 \"${LINUX_ARM64_SHA}\"
    else
      url \"https://registry.npmjs.org/@yooz-labs/remi-linux-x64/-/remi-linux-x64-${VERSION}.tgz\"
      sha256 \"${LINUX_X64_SHA}\"
    end
  end

  def install
    bin.install \"bin/remi\"
    # License, notice and the bundled packages' notices (#1131); a tarball from
    # before #1131 has no THIRD_PARTY_NOTICES, so only what exists is installed.
    doc.install Dir[\"LICENSE\", \"NOTICE\", \"THIRD_PARTY_NOTICES\"]
  end

  test do
    assert_match \"remi #{version}\", shell_output(\"#{bin}/remi --version\")
  end
end
"

echo "==> Generated formula for remi ${VERSION}" >&2
echo "$FORMULA"
