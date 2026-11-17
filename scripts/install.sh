#!/bin/sh
# Doroko installer / updater (Linux + macOS). Re-run any time to update.
#   enroll: curl -fsSL <server>/install.sh | DOROKO_TOKEN='...' sh
#   update: curl -fsSL <server>/install.sh | sh
set -eu
umask 077
SERVER='{{SERVER}}'
HASHES='{{HASHES}}'
TOKEN="${DOROKO_TOKEN:-}"; unset DOROKO_TOKEN
TOTAL=8; N=0

if [ -t 1 ]; then C1='\033[36m'; C2='\033[90m'; CG='\033[32m'; CY='\033[33m'; CR='\033[31m'; C0='\033[0m'; else C1=''; C2=''; CG=''; CY=''; CR=''; C0=''; fi
step() { N=$((N + 1)); printf "${C1}[%s/%s] %s${C0}\n" "$N" "$TOTAL" "$1"; }
ok()   { printf "${C2}      %s${C0}\n" "$1"; }
die()  { printf "\n${CR}Installation failed: %s${C0}\n" "$1" >&2; exit 1; }

printf '\nDoroko installer\nServer: %s\n\n' "$SERVER"

step "Checking this machine"
[ "$(id -u)" -ne 0 ] || die "do not run as root; the daemon runs as your user."
os=$(uname -s | tr 'A-Z' 'a-z'); m=$(uname -m)
case "$os" in linux) ;; darwin) ;; *) die "unsupported OS: $os";; esac
case "$m" in x86_64|amd64) a=x64;; aarch64|arm64) a=arm64;; *) die "unsupported architecture: $m";; esac
plat="$os-$a"
want=$(printf '%s\n' "$HASHES" | awk -v p="$plat" '$1==p {print $2}')
[ -n "$want" ] || die "the server has no build for $plat"
command -v curl >/dev/null 2>&1 || die "curl is required"
ok "$plat"

if [ "$os" = darwin ]; then
  DIR="$HOME/Library/Application Support/Doroko"
else
  DIR="${XDG_CONFIG_HOME:-$HOME/.config}/doroko"
fi
BIN="$DIR/doroko"
LINKDIR="$HOME/.local/bin"
LINK="$LINKDIR/doroko"
[ -f "$DIR/config.json" ] || [ -n "$TOKEN" ] || die "not enrolled yet: generate an install command from the dashboard (it includes a one-time token)."
if [ -f "$DIR/config.json" ] && [ -z "$TOKEN" ]; then ok "existing installation found: updating"; else ok "new installation"; fi

step "Preparing a private install folder"
mkdir -p "$DIR"; chmod 700 "$DIR"
ok "$DIR"

step "Downloading the Doroko daemon"
tmp="$BIN.new"
curl -fL --proto '=https,http' --progress-bar -o "$tmp" "$SERVER/dl/$plat" || die "download failed"
ok "$(du -h "$tmp" | awk '{print $1}') downloaded"

step "Verifying the download (SHA-256)"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp" | awk '{print $1}'); else got=$(shasum -a 256 "$tmp" | awk '{print $1}'); fi
[ "$got" = "$want" ] || { rm -f "$tmp"; die "checksum mismatch (expected $want, got $got); aborting"; }
chmod 700 "$tmp"
ok "checksum matches the server build"

step "Installing (and adding the \"doroko\" command)"
if [ "$os" = darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.doroko.daemon.plist"
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
else
  systemctl --user stop doroko.service >/dev/null 2>&1 || true
fi
mv -f "$tmp" "$BIN"
rm -f "$DIR/doroko-daemon"   # name used by older installs
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$BIN" >/dev/null 2>&1 || true
mkdir -p "$LINKDIR"
ln -sf "$BIN" "$LINK"
ok "linked $LINK"
case ":$PATH:" in
  *":$LINKDIR:"*) ok "already on your PATH" ;;
  *) printf "${CY}      %s is not on your PATH. Add it with:  export PATH=\"\$HOME/.local/bin:\$PATH\"  (put that line in your shell profile)${C0}\n" "$LINKDIR" ;;
esac

step "Enrolling this device"
if [ -n "$TOKEN" ]; then DOROKO_TOKEN="$TOKEN" "$BIN" enroll --server "$SERVER" || die "enrollment failed (the token may have expired or been used already). Generate a new command in the dashboard."
else ok "already enrolled; keeping the existing identity"; fi

step "Setting up the background service (starts at login, restarts on failure)"
SERVICE_OK=0
if [ "$os" = darwin ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  BIN_XML=$(printf '%s' "$BIN" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g') # the path goes into XML: escape it
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.doroko.daemon</string>
<key>ProgramArguments</key><array><string>$BIN_XML</string><string>run</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
PL
  launchctl bootstrap "gui/$(id -u)" "$PLIST" && SERVICE_OK=1
  [ "$SERVICE_OK" = 1 ] && ok "launch agent dev.doroko.daemon loaded"
else
  if systemctl --user show-environment >/dev/null 2>&1; then
    mkdir -p "$HOME/.config/systemd/user"
    # systemd splits ExecStart on spaces and treats % specially: quote the path and escape what systemd would interpret
    BIN_UNIT=$(printf '%s' "$BIN" | sed -e 's|\\|\\\\|g' -e 's|"|\\"|g' -e 's|%|%%|g')
    cat > "$HOME/.config/systemd/user/doroko.service" <<UNIT
[Unit]
Description=Doroko daemon
After=network-online.target
[Service]
ExecStart="$BIN_UNIT" run
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now doroko.service && SERVICE_OK=1
    [ "$SERVICE_OK" = 1 ] && ok "systemd user service doroko.service enabled"
    loginctl enable-linger "$USER" >/dev/null 2>&1 || printf "${CY}      note: run 'sudo loginctl enable-linger %s' to keep the daemon running when you are logged out${C0}\n" "$USER"
  else
    printf "${CY}      systemd user services are not available in this session; the daemon will run unmanaged.${C0}\n"
  fi
fi

step "Starting the daemon and waiting for it to connect"
if [ "$SERVICE_OK" != 1 ]; then "$BIN" start || true; fi
sleep 1
if "$BIN" status --wait 40; then
  printf "\n${CG}Doroko is installed and connected. The device is now online in your dashboard.${C0}\n"
else
  printf "\n${CY}Doroko is installed, but this device has NOT connected to the server yet.${C0}\n"
  printf "${CY}The details above say why. To investigate:  doroko logs${C0}\n"
fi
printf '\nHandy commands:\n  doroko            status; starts the daemon in the background if needed\n  doroko logs -f    follow the daemon log\n  doroko restart    restart it\n  doroko uninstall  remove Doroko from this machine\n'
