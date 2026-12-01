#!/bin/sh
# Installs TGTHR on macOS or Linux.
#
#   curl -fsSL https://raw.githubusercontent.com/sychurchilly/tgthr-ide/main/install.sh | sh
#
# It finds the newest release on GitHub, downloads the build for this computer, checks the download
# against the checksum GitHub publishes for it, and puts the app in place:
#   macOS: /Applications/TGTHR.app
#   Linux: ~/.local/bin/TGTHR.AppImage, with an entry in the applications menu
# Nothing else is changed on the computer. The source of this script is in the project's repository.

set -eu
repo="sychurchilly/tgthr-ide"

say() { printf '%s\n' "$*"; }
fail() { printf 'TGTHR was not installed: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "this script needs '$1', which was not found."; }
need curl

os="${TGTHR_INSTALL_OS:-$(uname -s)}"
machine="${TGTHR_INSTALL_ARCH:-$(uname -m)}"
case "$os" in
  Darwin)
    # A terminal running under Rosetta says x86_64 on an Apple Silicon Mac: ask the system itself.
    if [ -z "${TGTHR_INSTALL_ARCH:-}" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then machine="arm64"; fi
    case "$machine" in arm64|aarch64) part="mac-arm64.dmg" ;; x86_64) part="mac-x64.dmg" ;; *) fail "unsupported Mac processor '$machine'." ;; esac ;;
  Linux)
    case "$machine" in x86_64|amd64) part="linux-x86_64.AppImage" ;; *) fail "there is no Linux build for '$machine' yet (only 64-bit Intel/AMD)." ;; esac ;;
  *) fail "this script is for macOS and Linux. On Windows, see the README for the PowerShell command." ;;
esac

say "Looking for the newest TGTHR release..."
info="$(curl -sSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: tgthr-install' "https://api.github.com/repos/$repo/releases/latest")" \
  || fail "could not reach GitHub. Check the internet connection and try again."
case "$info" in
  *'"tag_name"'*) ;;
  *'rate limit'*) fail "GitHub is limiting requests from this network right now. Try again in a few minutes." ;;
  *) fail "GitHub did not return the release list. Try again in a few minutes." ;;
esac

# Each file in the release is listed with its name, then its checksum, then its download address.
# (GitHub sends it all on one line, so it is split at the commas first.)
found="$(printf '%s\n' "$info" | tr ',' '\n' | awk -v part="$part" '
  /"name":/ { n = $0; sub(/.*"name": *"/, "", n); sub(/".*/, "", n) }
  /"digest":/ { d = $0; sub(/.*"digest": *"?/, "", d); sub(/"?,? *$/, "", d) }
  /"browser_download_url":/ {
    u = $0; sub(/.*"browser_download_url": *"/, "", u); sub(/".*/, "", u)
    if (length(n) >= length(part) && substr(n, length(n) - length(part) + 1) == part) { print n; print d; print u; exit }
    d = ""
  }')"
name="$(printf '%s\n' "$found" | sed -n 1p)"
digest="$(printf '%s\n' "$found" | sed -n 2p)"
url="$(printf '%s\n' "$found" | sed -n 3p)"
[ -n "$url" ] || fail "the newest release has no file for this computer yet ($part). If it was published in the last few minutes, try again shortly."

work="$(mktemp -d 2>/dev/null || mktemp -d -t tgthr)"
mounted=""
cleanup() { [ -n "$mounted" ] && hdiutil detach "$mounted" -quiet >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT INT TERM
file="$work/$name"

say "Downloading $name..."
curl -fL --retry 3 --progress-bar -o "$file" "$url" || fail "the download did not finish. Run the command again."

# The checksum GitHub recorded when the file was published.
want="${digest#sha256:}"
if [ "$want" != "$digest" ] && [ ${#want} -eq 64 ]; then
  if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$file" | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then got="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  else got=""; fi
  if [ -n "$got" ]; then
    [ "$got" = "$want" ] || fail "the download does not match the published file, so it was not installed. Run the command again."
    say "Download checked against the published file."
  fi
fi

if [ -n "${TGTHR_INSTALL_DRYRUN:-}" ]; then say "Dry run: $name was downloaded and checked, and nothing was installed."; exit 0; fi

if [ "$os" = "Darwin" ]; then
  mounted="$(hdiutil attach "$file" -nobrowse -readonly | awk -F'\t' '/\/Volumes\// { print $NF; exit }')"
  [ -n "$mounted" ] && [ -d "$mounted/TGTHR.app" ] || fail "the disk image could not be opened."
  dest="/Applications"
  [ -w "$dest" ] || { dest="$HOME/Applications"; mkdir -p "$dest"; }
  if pgrep -x TGTHR >/dev/null 2>&1; then fail "TGTHR is open. Quit it and run the command again."; fi
  rm -rf "$dest/TGTHR.app"
  cp -R "$mounted/TGTHR.app" "$dest/"
  # A copy from when the app was called Spark is this same app under its old name: remove it.
  for oldapp in "/Applications/Spark.app" "$HOME/Applications/Spark.app"; do
    if [ -d "$oldapp" ] && [ "$(defaults read "$oldapp/Contents/Info" CFBundleIdentifier 2>/dev/null || true)" = "local.spark.ide" ]; then rm -rf "$oldapp" 2>/dev/null || true; fi
  done
  # An older copy in the other Applications folder would otherwise be the one that opens.
  if [ "$dest" != "/Applications" ] && [ -d "/Applications/TGTHR.app" ]; then say "Note: an older TGTHR is also in /Applications. Remove it so the new one is the one that opens."; fi
  xattr -cr "$dest/TGTHR.app" >/dev/null 2>&1 || true
  say "Done. TGTHR is in $dest. Open it from there or from Spotlight."
else
  bin="$HOME/.local/bin"
  apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$bin" "$apps"
  mv -f "$file" "$bin/TGTHR.AppImage"
  chmod +x "$bin/TGTHR.AppImage"
  # The logo for the menu entry (the entry still works without it).
  icons="${XDG_DATA_HOME:-$HOME/.local/share}/icons"
  mkdir -p "$icons"
  curl -fsSL -o "$icons/tgthr.png" "https://raw.githubusercontent.com/$repo/main/assets/icon-256.png" 2>/dev/null || rm -f "$icons/tgthr.png"
  # Recent Ubuntu (24.04 and later) stops this kind of app from starting unless its sandbox is turned off.
  flags=""
  if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then flags=" --no-sandbox"; fi
  cat > "$apps/tgthr.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=TGTHR
Comment=Code editor with an AI assistant
Exec="$bin/TGTHR.AppImage"$flags %U
Icon=$icons/tgthr.png
Terminal=false
Categories=Development;IDE;
StartupWMClass=TGTHR
EOF
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
  say "Done. TGTHR is in your applications menu, or run: $bin/TGTHR.AppImage$flags"
  say "If it does not start, your system may need the 'libfuse2' package."
fi
