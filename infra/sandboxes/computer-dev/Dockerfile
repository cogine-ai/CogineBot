# Build the standard computer first or pass a published COMPUTER_IMAGE.
ARG COMPUTER_IMAGE=rakazo/computer:local
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node
WORKDIR /opt/tsx
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM rust:1.91-slim-bookworm@sha256:8514999d4786ef12efe89239e86b3d0a021b94b9d35108c8efe6c79ca7dc1a65 AS rust
# Use the real binaries, not rustup proxies that depend on a user's home.
RUN mv /usr/local/rustup/toolchains/* /opt/rust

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
# Project shells run under env -i with a fixed PATH.
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s /opt/tsx/node_modules/.bin/tsx /usr/local/bin/tsx \
    && for tool in rustc rustdoc cargo; do ln -s "/opt/rust/bin/$tool" "/usr/local/bin/$tool"; done
USER 1000:1000
COPY --chmod=555 rustdoc /opt/rakazo-project/bin/rustdoc
COPY --chmod=555 smoke.sh /opt/rakazo-project/check-dev-tools
RUN /opt/rakazo-project/check-dev-tools
ENV LD_PRELOAD=/usr/local/lib/libnss_wrapper.so
