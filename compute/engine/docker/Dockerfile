# Supply a trusted glibc Linux base with bash, sh and coreutils. Copy only
# the matching Linux Host and holder binaries into the build context.
ARG BASE=debian:trixie-slim
FROM ${BASE}
USER 0:0
RUN mkdir /workspace /weave && chown 65534:65534 /workspace /weave && chmod 700 /workspace /weave
COPY weave-compute-host weave-holder /usr/local/bin/
USER 65534:65534
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/weave-compute-host", "serve", "/weave", "/workspace"]
