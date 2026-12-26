ARG NODE_IMAGE=node:22-bookworm-slim@sha256:18052396bf1d0c6e0a8c58181b5c1457da19409efbd5032a3f4d86974e74d13c

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
# PDF text and scanned-page previews, with no GUI or network service.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HOME=/data \
    PROTONMAIL_MCP_HOST=0.0.0.0 \
    PROTONMAIL_MCP_DATA_DIR=/data \
    PROTONMAIL_MCP_BRIDGE_GRPC_CONFIG=/run/protonmail-bridge/grpcServerConfig.json
LABEL org.opencontainers.image.title="protonmail-mcp" \
      org.opencontainers.image.description="Headless, label-scoped Proton Mail Bridge MCP server" \
      org.opencontainers.image.source="https://github.com/FarisZR/protonmail-mcp" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker/ ./docker/
COPY LICENSE ./
RUN chmod 0755 docker/entrypoint.sh \
 && printf '#!/bin/sh\nexec node /app/dist/index.js "$@"\n' > /usr/local/bin/protonmail-mcp \
 && chmod 0755 /usr/local/bin/protonmail-mcp \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PROTONMAIL_MCP_PORT||8788)+'/.well-known/oauth-protected-resource').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["daemon"]
