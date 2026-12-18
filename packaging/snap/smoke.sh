#!/bin/bash
# Only for a disposable CI user. Start a desktop Secret Portal on the session that runs the Snap.
set -euo pipefail

export XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_TYPE=x11
dbus-update-activation-environment --systemd DISPLAY XAUTHORITY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE
printf ci | gnome-keyring-daemon --replace --unlock --components=secrets -d >/dev/null
systemctl --user restart xdg-desktop-portal.service
busctl --user introspect org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop org.freedesktop.portal.Secret

exec node apps/desktop/test/e2e/packaged-app.ts /snap/bin/mr-streamer
