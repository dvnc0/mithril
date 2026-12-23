FROM node:24-slim AS browser-driver
WORKDIR /opt/mithril
RUN npm install --no-audit --no-fund --ignore-scripts playwright-core@1.66.1

FROM debian:13-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates coreutils curl file git jq less procps python3 ripgrep socat unzip zip \
      chromium chromium-sandbox dbus fonts-dejavu-core fonts-liberation fonts-noto-color-emoji libnss3-tools \
      adwaita-icon-theme hsetroot openbox pcmanfm scrot tigervnc-standalone-server xauth xclip xdotool xterm \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1000 --create-home --home-dir /workspace --shell /bin/bash bot \
 && chown 1000:1000 /workspace

# Debian's Node is too old to run TypeScript or to use the proxy by itself.
COPY --from=browser-driver /usr/local/bin/node /usr/local/bin/node
COPY --from=browser-driver /opt/mithril /opt/mithril
# Keeps the browser from contacting Google services on its own.
COPY chromium-policy.json /etc/chromium/policies/managed/mithril.json
COPY browser.mjs wallpaper.png /opt/mithril/
COPY --chmod=755 start.sh /usr/local/bin/mithril-start

USER 1000:1000
WORKDIR /workspace
ENV HOME=/workspace LANG=C.UTF-8 DISPLAY=:1
CMD ["mithril-start"]
