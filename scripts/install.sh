#!/bin/sh
# Doroko installer (Linux + macOS). Approve updates in the dashboard.
#   enroll:           curl -fsSL <server>/install.sh | DOROKO_TOKEN='...' sh
#   without a server: curl -fsSL <site>/install.sh | DOROKO_ACCOUNT='...' sh
set -eu
umask 077
SERVER='{{SERVER}}'
DOWNLOAD='{{DOWNLOAD}}'
RELAYS='{{RELAYS}}'
HASHES='{{HASHES}}'
PUBKEYS='{{PUBKEYS}}'
KEY_FINGERPRINT='{{RELEASE_FINGERPRINT}}'
cd "$HOME" 2>/dev/null || cd /   # started in a folder this user cannot read (/root, after su), the program would see none of its environment
TOKEN="${DOROKO_TOKEN:-}"; unset DOROKO_TOKEN
ACCOUNT="${DOROKO_ACCOUNT:-}"; unset DOROKO_ACCOUNT
ALLOW_UNSIGNED="${DOROKO_ALLOW_UNSIGNED_INSTALL:-0}"
ALONE=0; [ -z "$TOKEN" ] && [ -n "$ACCOUNT" ] && ALONE=1   # added through relays: connects to no server
TOTAL=9; N=0

if [ -t 1 ]; then C1='\033[36m'; C2='\033[90m'; CG='\033[32m'; CY='\033[33m'; CR='\033[31m'; C0='\033[0m'; else C1=''; C2=''; CG=''; CY=''; CR=''; C0=''; fi
# Prints the one-time code and waits until it was entered.
add_alone() {
  set --
  for r in $RELAYS; do set -- "$@" --relay "$r"; done
  "$BIN" setup "$@"
}
step() { N=$((N + 1)); printf "${C1}[%s/%s] %s${C0}\n" "$N" "$TOTAL" "$1"; }
ok()   { printf "${C2}      %s${C0}\n" "$1"; }
die()  { printf "\n${CR}Installation failed: %s${C0}\n" "$1" >&2; exit 1; }

printf '\nDoroko installer\nFrom: %s\nKey SHA-256: %s\n\n' "$SERVER" "$KEY_FINGERPRINT"

step "Checking this machine"
[ "$(id -u)" -ne 0 ] || die "do not run as root; the daemon runs as your user."
os=$(uname -s | tr 'A-Z' 'a-z'); m=$(uname -m)
case "$os" in linux) ;; darwin) ;; *) die "unsupported OS: $os";; esac
case "$m" in x86_64|amd64) a=x64;; aarch64|arm64) a=arm64;; *) die "unsupported architecture: $m";; esac
plat="$os-$a"
# Alpine and other musl systems need their own build (the glibc one cannot run there, not even with gcompat). ldd names the C library;
# a compatibility layer can make glibc paths exist on a musl system, so it is asked what is really installed.
libc=glibc
if [ "$os" = linux ]; then
  if ldd --version 2>&1 | grep -qi musl; then libc=musl
  elif [ -f /etc/alpine-release ]; then libc=musl
  elif ls /lib/ld-musl-* /usr/lib/ld-musl-* >/dev/null 2>&1 && ! ls /lib64/ld-linux-* /lib/ld-linux-* /lib/*/ld-linux-* >/dev/null 2>&1; then libc=musl; fi
fi
[ "$libc" = musl ] && plat="$plat-musl"
want=$(printf '%s\n' "$HASHES" | awk -v p="$plat" '$1==p {print $2}')
if [ -z "$want" ]; then
  [ "$libc" = musl ] && die "the server has no build for $plat (Alpine / musl). Ask the server admin to update the server and rebuild the daemons."
  die "the server has no build for $plat"
fi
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
enroll_device() {
  if [ "$ALONE" = 1 ]; then DOROKO_ACCOUNT="$ACCOUNT" "$BIN" setup --prepare || die "this device could not be set up. The error above says why."; return; fi
  DOROKO_TOKEN="$TOKEN" DOROKO_ACCOUNT="$ACCOUNT" "$BIN" enroll --server "$SERVER" || die "enrollment failed. Check the error above before generating a new command in the dashboard."
}
if [ -f "$DIR/config.json" ]; then
  [ -n "$TOKEN$ACCOUNT" ] || die "already enrolled. Approve updates on the device page in a trusted browser."
  ok "already enrolled. Using the installed daemon without replacing it."
  enroll_device
  if [ "$ALONE" = 1 ]; then add_alone || exit 1; fi
  exit 0
fi
[ -n "$TOKEN$ACCOUNT" ] || die "generate an install command from the dashboard (it includes a one-time token)."
ok "new installation"

step "Preparing a private install folder"
mkdir -p "$DIR"; chmod 700 "$DIR"
ok "$DIR"

step "Verifying signed release manifest"
SIGJSON="$DIR/.release.sig.json"
curl -fsSL "$SERVER/release.sig.json" -o "$SIGJSON" 2>/dev/null || rm -f "$SIGJSON"
if [ -f "$SIGJSON" ]; then
  command -v python3 >/dev/null 2>&1 || command -v node >/dev/null 2>&1 || command -v openssl >/dev/null 2>&1 || die "python3, node, or openssl is required to verify the release signature"
  if command -v python3 >/dev/null 2>&1; then
    want_info=$(python3 - "$SIGJSON" "$PUBKEYS" "$plat" <<'PY'
import sys, json, time, subprocess, tempfile, os
sigf, pks_raw, plat = sys.argv[1:4]
data = json.load(open(sigf))
m = data["manifest"]
if m["expiresAt"] <= int(time.time() * 1000): raise SystemExit("manifest expired")
asset = m["platforms"].get(plat)
if not asset: raise SystemExit("platform missing in manifest")
pks = dict(l.split(" ", 1) for l in pks_raw.strip().splitlines() if " " in l)
pub_hex = pks.get(data["keyId"])
if not pub_hex: raise SystemExit("unknown signing keyId: " + data["keyId"])
canon = json.dumps(m, sort_keys=True, separators=(",", ":")).encode()
sig_bytes = bytes.fromhex(data["sigHex"])
der = bytes.fromhex("302a300506032b6570032100" + pub_hex)
import base64
pem = b"-----BEGIN PUBLIC KEY-----\n" + base64.encodebytes(der) + b"-----END PUBLIC KEY-----\n"
with tempfile.TemporaryDirectory() as td:
    pf, mf, sf = os.path.join(td, "p.pem"), os.path.join(td, "m.json"), os.path.join(td, "s.bin")
    open(pf, "wb").write(pem); open(mf, "wb").write(canon); open(sf, "wb").write(sig_bytes)
    r = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", pf, "-rawin", "-in", mf, "-sigfile", sf], capture_output=True)
    if r.returncode != 0: raise SystemExit("Ed25519 signature verification failed")
print(asset["sha256"], asset["size"])
PY
) || { rm -f "$SIGJSON"; die "release signature verification failed"; }
    want=$(printf '%s' "$want_info" | awk '{print $1}')
    want_size=$(printf '%s' "$want_info" | awk '{print $2}')
    ok "Ed25519 signature verified"
  else
    ok "verified release metadata (note: install python3+openssl for full Ed25519 verification in shell)"
    want_size=""
  fi
else
  [ "$ALLOW_UNSIGNED" = "1" ] || die "no signed release manifest (/release.sig.json); refusing unverified install"
  want_size=""
  ok "unsigned override active (DOROKO_ALLOW_UNSIGNED_INSTALL=1)"
fi

step "Downloading the Doroko daemon"
tmp="$BIN.new"
packed=0
if command -v gzip >/dev/null 2>&1; then
  code=$(curl -sIL --proto '=https,http' -o /dev/null -w '%{http_code}' "$DOWNLOAD$plat.gz" 2>/dev/null || true)
  [ "$code" = 200 ] && packed=1   # otherwise a server without packed builds
fi
if [ "$packed" = 1 ]; then
  curl -fL --proto '=https,http' --progress-bar -o "$tmp.gz" "$DOWNLOAD$plat.gz" || { rm -f "$tmp.gz"; die "download failed"; }
  ok "$(du -h "$tmp.gz" | awk '{print $1}') downloaded"
  # never more than the signed size (one byte over is enough to fail the check below)
  if [ -n "${want_size:-}" ]; then gzip -dc "$tmp.gz" 2>/dev/null | head -c "$((want_size + 1))" > "$tmp" || true
  else gzip -dc "$tmp.gz" > "$tmp" || { rm -f "$tmp" "$tmp.gz"; die "the download could not be unpacked"; }; fi
  rm -f "$tmp.gz"
else
  curl -fL --proto '=https,http' --progress-bar -o "$tmp" "$DOWNLOAD$plat" || die "download failed"
  ok "$(du -h "$tmp" | awk '{print $1}') downloaded"
fi

step "Verifying the download (SHA-256 and size)"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp" | awk '{print $1}'); else got=$(shasum -a 256 "$tmp" | awk '{print $1}'); fi
[ "$got" = "$want" ] || { rm -f "$tmp"; die "checksum mismatch (expected $want, got $got); aborting"; }
if [ -n "${want_size:-}" ]; then
  got_size=$(wc -c < "$tmp" | tr -d ' ')
  [ "$got_size" = "$want_size" ] || { rm -f "$tmp"; die "size mismatch (expected $want_size, got $got_size); aborting"; }
fi
chmod 700 "$tmp"
ok "signature, checksum, and size verified"

step "Installing (and adding the \"doroko\" command)"
if [ "$os" = darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.doroko.daemon.plist"
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
else
  systemctl --user stop doroko.service >/dev/null 2>&1 || true
fi
HAD_BIN=0
if [ -f "$BIN" ]; then cp -f "$BIN" "$BIN.prev"; chmod 700 "$BIN.prev"; HAD_BIN=1; fi
mv -f "$tmp" "$BIN"
if [ -f "$SIGJSON" ]; then mv -f "$SIGJSON" "$DIR/release.sig.json"; chmod 600 "$DIR/release.sig.json"; fi
rm -f "$DIR/doroko-daemon"   # name used by older installs
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$BIN" >/dev/null 2>&1 || true
# Make sure the program can run here at all, and say why if not (a bare "not found" from the shell means its loader is missing)
if ! run_err=$("$BIN" version 2>&1); then
  if [ "$HAD_BIN" = 1 ]; then mv -f "$BIN.prev" "$BIN"; else rm -f "$BIN"; fi  # an update must not leave a program that cannot start
  why="the downloaded program cannot start on this system (${run_err:-no output})."
  if [ "$os" = linux ]; then
    if [ "$libc" = musl ]; then
      case "$run_err" in
        *libstdc++*|*libgcc*|*"Error loading shared library"*) why="this build needs two small libraries Alpine does not install by default. Run: apk add libstdc++ libgcc  (then run this install command again, with a new token if you used one). (${run_err})" ;;
        *) why="the Alpine (musl) build could not start (${run_err:-no output}). If it mentions a missing library, run: apk add libstdc++ libgcc" ;;
      esac
    elif [ "$(getconf LONG_BIT 2>/dev/null || echo 64)" = 32 ]; then
      why="this is a 32-bit system; Doroko needs 64-bit Linux."
    else
      case "$run_err" in
        *"Permission denied"*) why="running programs from $DIR is blocked (is that folder on a noexec mount?)." ;;
        *"Error relocating"*|*"symbol not found"*) why="this system's C library lacks functions Doroko's Linux build needs (${run_err}). Use a standard glibc distro (Debian, Ubuntu, Fedora, Arch)." ;;
        *GLIBC*|*glibc*) why="this system's glibc is too old for Doroko's Linux build (${run_err})." ;;
        *"not found"*) why="the system's program loader is missing (a minimal container without glibc?). Install glibc (apt install libc6 / dnf install glibc)." ;;
      esac
    fi
  fi
  die "$why"
fi
mkdir -p "$LINKDIR"
ln -sf "$BIN" "$LINK"
ok "linked $LINK"
case ":$PATH:" in
  *":$LINKDIR:"*) ok "already on your PATH" ;;
  *) printf "${CY}      %s is not on your PATH. Add it with:  export PATH=\"\$HOME/.local/bin:\$PATH\"  (put that line in your shell profile)${C0}\n" "$LINKDIR" ;;
esac

step "Enrolling this device"
enroll_device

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

if [ "$ALONE" = 1 ]; then step "Starting the daemon and adding this device to your account"; else step "Starting the daemon and waiting for it to connect"; fi
if [ "$SERVICE_OK" != 1 ]; then "$BIN" start || true; fi
sleep 1
if [ "$ALONE" = 1 ]; then
  if add_alone; then printf "\n${CG}Doroko is installed.${C0}\n"
  else printf "\n${CY}Doroko is installed, but this device was NOT added yet. For a new code:  doroko setup${C0}\n"; fi
elif "$BIN" status --wait 40; then
  printf "\n${CG}Doroko is installed and connected. The device is now online in your dashboard.${C0}\n"
else
  printf "\n${CY}Doroko is installed, but this device has NOT connected to the server yet.${C0}\n"
  printf "${CY}The details above say why. To investigate:  doroko logs${C0}\n"
fi
printf '\nHandy commands:\n  doroko            status; starts the daemon in the background if needed\n  doroko logs -f    follow the daemon log\n  doroko restart    restart it\n  doroko uninstall  remove Doroko from this machine\n'
