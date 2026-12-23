#!/bin/sh
# Runs the bot's desktop. The container has no network: the two local ports lead to Mithril's egress
# proxy on the host. Port 3129 is for the browser, where unlisted sites are blocked without asking.
mkdir -p /tmp/mithril

keep() {
  while true; do
    "$@" >/dev/null 2>&1
    sleep 1
  done
}

keep socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/mithril/egress.sock &
keep socat TCP-LISTEN:3129,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/mithril/browser.sock &
keep Xvnc :1 -geometry 1280x800 -depth 24 -rfbport -1 -rfbunixpath /tmp/mithril/vnc.sock -SecurityTypes None -AlwaysShared &
until [ -S /tmp/.X11-unix/X1 ]; do sleep 0.05; done
keep openbox &
# Without this the empty screen is black, which looks like a computer that did not start.
hsetroot -cover /opt/mithril/wallpaper.png >/dev/null 2>&1
keep node /opt/mithril/browser.mjs &
wait
