#!/bin/sh
# The container has no network. This local port leads to Mithril's egress proxy on the host.
while true; do
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/mithril/egress.sock
  sleep 1
done
