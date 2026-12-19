# Build the standard computer first or pass a published COMPUTER_IMAGE.
ARG COMPUTER_IMAGE=rakazo/computer:local
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node
WORKDIR /opt/tsx
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM rust:1.91-slim-bookworm@sha256:8514999d4786ef12efe89239e86b3d0a021b94b9d35108c8efe6c79ca7dc1a65 AS rust
# Use the real binaries, not rustup proxies that depend on a user's home.
RUN mv /usr/local/rustup/toolchains/* /opt/rust

FROM ${COMPUTER_IMAGE} AS t3-runtime
USER root
ENV LD_PRELOAD=""
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      arm64) arch=arm64; sha=e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015 ;; \
      amd64) arch=x64; sha=ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4 ;; \
      *) exit 1 ;; \
    esac && curl -fsSL --retry 3 "https://github.com/pingdotgg/t3code/releases/download/v0.1.15/t3-0.1.15-linux-$arch.tar.gz" -o /tmp/t3.tar.gz \
    && echo "$sha  /tmp/t3.tar.gz" | sha256sum -c - \
    && mkdir /opt/t3 && tar -xzf /tmp/t3.tar.gz --strip-components=1 -C /opt/t3

FROM ${COMPUTER_IMAGE}
USER root
# The desktop entrypoint sets up NSS at runtime, after the build.
ENV LD_PRELOAD=""
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rust /opt/rust /opt/rust
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=node /opt/tsx /opt/tsx
COPY --from=t3-runtime /opt/t3 /opt/t3
RUN ln -s /opt/t3/t3 /usr/local/bin/t3 && ln -s /opt/tsx/node_modules/.bin/codex /usr/local/bin/codex
# Project shells run under env -i with a fixed PATH.
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s /opt/tsx/node_modules/.bin/tsx /usr/local/bin/tsx \
    && for tool in rustc rustdoc cargo; do ln -s "/opt/rust/bin/$tool" "/usr/local/bin/$tool"; done
# Use a separate profile for the local T3 UI. Keep the automation browser unchanged.
RUN apt-get update && apt-get install -y --no-install-recommends firefox-esr \
    && rm -rf /var/lib/apt/lists/* \
    && sed -i '/^\[end\]/i\  [exec] (T3 Code) {rakazo-t3 --desktop}' /etc/rakazo/fluxbox/menu
USER 1000:1000
COPY --chmod=555 rustdoc /opt/rakazo-project/bin/rustdoc
COPY --chmod=555 smoke.sh /opt/rakazo-project/check-dev-tools
RUN /opt/rakazo-project/check-dev-tools
ENV LD_PRELOAD=/usr/local/lib/libnss_wrapper.so
COPY --chmod=555 rakazo-t3 /usr/local/bin/rakazo-t3
COPY --chmod=555 rakazo-t3-mcp /usr/local/bin/rakazo-t3-mcp
COPY --chmod=555 pair-t3-mcp.py /usr/local/lib/rakazo-pair-t3.py
LABEL ai.cogine.computer.t3="1"
