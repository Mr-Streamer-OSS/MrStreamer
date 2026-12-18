#!/bin/bash
# A fresh Ubuntu Actions runner, with no Store credentials. Exercise the same desktop session
# for a local package and the signed revision a user gets from the Store.
set -euo pipefail

case "$1" in
  local)
    sudo snap install --dangerous dist-snap/*.snap
    ;;
  edge)
    [[ "$REVISION" =~ ^[1-9][0-9]*$ && "$SHA256" =~ ^[a-f0-9]{64}$ ]]
    sudo snap install mr-streamer --edge
    snap list mr-streamer
    snap list mr-streamer | awk -v rev="$REVISION" -v version="$VERSION" \
      '$1=="mr-streamer" && $2==version && $3==rev && $4=="latest/edge" { found=1 } END { exit !found }'
    echo "$SHA256  /var/lib/snapd/snaps/mr-streamer_$REVISION.snap" | sudo sha256sum --strict -c -
    ;;
  *) exit 1 ;;
esac
test "$(snap debug confinement)" = strict
connections=$(snap connections mr-streamer)
grep -Eq '^browser-support +mr-streamer:browser-support +:browser-support' <<<"$connections"
if grep -Eq 'password-manager-service|mpris' <<<"$connections"; then exit 1; fi

# The first Store build was a Snap-only rebuild. Its release tag predates the portal launcher.
smoke=packaging/snap/smoke.sh
if [[ "$1" == edge && ! -f "$smoke" ]]; then smoke=".workflow/$smoke"; fi

sudo apt-get update -qq
sudo apt-get install -y -qq xvfb gnome-keyring dbus-user-session xdg-desktop-portal xdg-desktop-portal-gtk
# The Secret Portal identifies the caller by its snap scope on the user's session bus.
sudo loginctl enable-linger "$USER"
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
for _ in $(seq 60); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 1; done
mkdir -p ~/snap-e2e
systemd-run --user --wait --pipe --collect --working-directory="$PWD" \
  --setenv=PATH="$PATH" --setenv=TMPDIR="$HOME/snap-e2e" \
  --setenv=MR_STREAMER_FFMPEG=/snap/mr-streamer/current/app/resources/ffmpeg/ffmpeg \
  xvfb-run -a bash "$smoke"
