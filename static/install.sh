#!/bin/sh
# Installs the moot command on macOS or Linux and checks the download before it is put in place.
#
#   curl -fsSL https://moot.phd/install.sh | sh
#
# MOOT_VERSION       The version to install, as 0.1.0. The newest by default.
# MOOT_INSTALL_DIR   Where the command goes. ~/.local/bin by default.
# MOOT_DOWNLOAD_URL  A directory holding a release's files, in place of the release's own.
set -eu

# One function, called on the last line, so a download cut short runs nothing.
main() {
  releases=https://github.com/variadic-sh/moot/releases
  dir="${MOOT_INSTALL_DIR:-$HOME/.local/bin}"
  version="${MOOT_VERSION:-}"
  version="${version#v}"
  base="${MOOT_DOWNLOAD_URL:-}"
  base="${base%/}"

  fail() {
    echo "moot install: $*" >&2
    exit 1
  }

  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    MINGW* | MSYS* | CYGWIN*) fail "on Windows, run this in PowerShell: irm https://moot.phd/install.ps1 | iex" ;;
    *) fail "there is no build for $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) cpu=x64 ;;
    arm64 | aarch64) cpu=arm64 ;;
    *) fail "there is no build for $(uname -m)" ;;
  esac
  # A shell under Rosetta says x86_64 on Apple silicon, which has a build of its own.
  if [ "$os" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2> /dev/null || echo 0)" = 1 ]; then
    cpu=arm64
  fi
  platform="$os-$cpu"
  if [ "$os" = linux ] && [ -z "$(getconf GNU_LIBC_VERSION 2> /dev/null)" ]; then
    platform="$platform-musl"
  fi

  if command -v curl > /dev/null 2>&1; then
    fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
  elif command -v wget > /dev/null 2>&1; then
    fetch() { wget -q -O "$2" "$1"; }
  else
    fail "needs curl or wget"
  fi
  for tool in tar gzip; do
    command -v "$tool" > /dev/null 2>&1 || fail "needs $tool"
  done
  if command -v sha256sum > /dev/null 2>&1; then
    sha256() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum > /dev/null 2>&1; then
    sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else
    fail "needs sha256sum or shasum to check the download"
  fi

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT INT TERM
  if [ -z "$version" ]; then
    fetch "${base:-$releases/latest/download}/VERSION" "$tmp/VERSION" || fail "cannot find the newest version"
    version="$(cat "$tmp/VERSION")"
  fi
  base="${base:-$releases/download/v$version}"
  asset="moot-$platform.tar.gz"
  fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "there is no moot $version"
  expected="$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "moot $version has no build for $platform"
  echo "Downloading moot $version ($platform)"
  fetch "$base/$asset" "$tmp/$asset" || fail "cannot download $base/$asset"
  [ "$(sha256 "$tmp/$asset")" = "$expected" ] || fail "$asset does not match its checksum. Nothing was installed."
  tar -xzf "$tmp/$asset" -C "$tmp"
  "$tmp/moot" --version > "$tmp/ran" 2>&1 || {
    sed 's/^/  /' "$tmp/ran" >&2
    case "$platform" in
      *-musl) fail "moot does not run here. On Alpine, first run: apk add libstdc++" ;;
      *) fail "moot does not run here. It needs macOS 13.5, or Linux with glibc 2.28." ;;
    esac
  }

  # Renamed into place, so a copy that is running keeps its file.
  mkdir -p "$dir"
  cp "$tmp/moot" "$dir/.moot.$$"
  chmod 755 "$dir/.moot.$$"
  mv -f "$dir/.moot.$$" "$dir/moot"
  doc="$(dirname "$dir")/share/doc/moot"
  mkdir -p "$doc" && cp "$tmp/LICENSES.txt" "$doc/" || echo "Could not write the licenses to $doc." >&2

  echo "Installed $("$dir/moot" --version) at $dir/moot"
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) echo "$dir is not on your PATH. Add this line to your shell's profile: export PATH=\"$dir:\$PATH\"" ;;
  esac
}

main "$@"
