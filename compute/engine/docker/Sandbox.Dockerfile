# Build with a five-file allowlist context. Both executables are Linux amd64.
FROM node:24-trixie AS node
FROM rust:1.95-trixie
USER 0:0
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --chmod=0700 compute pandofs-attach compute-directory sandbox-control verifier.mjs /usr/local/libexec/
RUN mkdir -m 700 /var/lib/weave-runs /home/work && chown 23456:23456 /home/work \
 && chmod -R go-w /usr/local/cargo /usr/local/rustup \
 && /usr/bin/python3 -I -c 'import socket' && /usr/bin/setpriv --reuid=23456 --regid=23456 --clear-groups \
    env HOME=/home/work CARGO_HOME=/home/work/.cargo sh -c 'rustc -V && cargo -V && node -v'
