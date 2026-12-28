# Ogmios from github.com/IntersectMBO/ogmios, commit 6163162a. It reads Dijkstra blocks and has no released image yet.
# nix checks the signature of the binary with the key from flake.nix of that repository.
FROM nixos/nix:2.31.2 AS fetch
ARG OGMIOS=/nix/store/8gpba2x2glcb81bh8h3na4xxafz2fzsz-ogmios-exe-ogmios-0
RUN nix-store --realise "$OGMIOS" \
      --option substituters https://cache.iog.io \
      --option extra-substituters https://cache.nixos.org \
      --option trusted-public-keys "cache.iog.io:WRJe6Seo/cztEAe2f1vTQw26eX+7A37tnps9jdUsgJA= cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=" \
 && mkdir -p /out/nix/store /out/bin \
 && cp -a $(nix-store -qR "$OGMIOS") /out/nix/store/ \
 && ln -s "$OGMIOS/bin/ogmios" /out/bin/ogmios

FROM busybox:1.37-glibc
COPY --from=fetch /out/nix /nix
COPY --from=fetch /out/bin/ogmios /bin/ogmios
HEALTHCHECK --interval=10s --timeout=5s --retries=1 CMD /bin/ogmios health-check
ENTRYPOINT ["/bin/ogmios"]
