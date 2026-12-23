FROM debian:13-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates coreutils curl file git jq less procps python3 ripgrep unzip zip \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1000 --create-home --home-dir /workspace --shell /bin/bash bot \
 && chown 1000:1000 /workspace

USER 1000:1000
WORKDIR /workspace
ENV HOME=/workspace LANG=C.UTF-8
CMD ["sleep", "infinity"]
