#!/bin/sh
# Doroko daemon installer / updater (Linux + macOS). Re-run any time to update.
#   enroll: curl -fsSL <server>/install.sh | DOROKO_TOKEN='...' sh
#   update: curl -fsSL <server>/install.sh | sh
set -eu
umask 077
SERVER='{{SERVER}}'
HASHES='{{HASHES}}'
TOKEN="${DOROKO_TOKEN:-}"; unset DOROKO_TOKEN

[ "$(id -u)" -ne 0 ] || { echo "Do not run as root; the daemon runs as your user." >&2; exit 1; }
os=$(uname -s | tr 'A-Z' 'a-z'); m=$(uname -m)
case "$os" in linux) ;; darwin) ;; *) echo "unsupported OS: $os" >&2; exit 1;; esac
case "$m" in x86_64|amd64) a=x64;; aarch64|arm64) a=arm64;; *) echo "unsupported arch: $m" >&2; exit 1;; esac
plat="$os-$a"
want=$(printf '%s\n' "$HASHES" | awk -v p="$plat" '$1==p {print $2}')
[ -n "$want" ] || { echo "no build for $plat" >&2; exit 1; }

if [ "$os" = darwin ]; then
  DIR="$HOME/Library/Application Support/Doroko"
else
  DIR="${XDG_CONFIG_HOME:-$HOME/.config}/doroko"
fi
BIN="$DIR/doroko-daemon"
[ -f "$DIR/config.json" ] || [ -n "$TOKEN" ] || { echo "Not enrolled: generate an install command from the dashboard." >&2; exit 1; }
mkdir -p "$DIR"; chmod 700 "$DIR"

tmp="$BIN.new"
curl -fsSL --proto '=https,http' -o "$tmp" "$SERVER/dl/$plat"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp" | awk '{print $1}'); else got=$(shasum -a 256 "$tmp" | awk '{print $1}'); fi
[ "$got" = "$want" ] || { rm -f "$tmp"; echo "checksum mismatch - aborting" >&2; exit 1; }
chmod 700 "$tmp"

# stop old daemon, swap binary
if [ "$os" = darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.doroko.daemon.plist"
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
else
  systemctl --user stop doroko.service >/dev/null 2>&1 || true
fi
mv -f "$tmp" "$BIN"
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$BIN" >/dev/null 2>&1 || true

if [ -n "$TOKEN" ]; then DOROKO_TOKEN="$TOKEN" "$BIN" enroll --server "$SERVER"; fi

if [ "$os" = darwin ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.doroko.daemon</string>
<key>ProgramArguments</key><array><string>$BIN</string><string>run</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
PL
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
else
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/doroko.service" <<UNIT
[Unit]
Description=Doroko daemon
After=network-online.target
[Service]
ExecStart=$BIN run
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now doroko.service
  loginctl enable-linger "$USER" >/dev/null 2>&1 || echo "note: run 'sudo loginctl enable-linger $USER' to keep the daemon running when logged out"
fi
echo "Doroko daemon installed and running."
