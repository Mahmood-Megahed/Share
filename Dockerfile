FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/signaling/package.json apps/signaling/package.json
COPY apps/client/package.json apps/client/package.json
COPY packages/client-sdk/package.json packages/client-sdk/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/transfer-core/package.json packages/transfer-core/package.json
RUN npm ci --ignore-scripts
COPY tsconfig.base.json eslint.config.mjs ./
COPY apps/signaling apps/signaling
COPY apps/client apps/client
COPY packages/client-sdk packages/client-sdk
COPY packages/protocol packages/protocol
COPY packages/transfer-core packages/transfer-core
RUN npm run build
RUN npm run check && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DISCOVERY_MODE=lan
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/signaling/package.json ./apps/signaling/package.json
COPY --from=build --chown=node:node /app/apps/signaling/dist ./apps/signaling/dist
COPY --from=build --chown=node:node /app/apps/client/dist ./apps/client/dist
COPY --from=build --chown=node:node /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build --chown=node:node /app/packages/protocol/dist ./packages/protocol/dist
USER node
EXPOSE 8787
HEALTHCHECK --interval=20s --timeout=3s --start-period=5s --retries=3 CMD ["node", "--input-type=module", "-e", "const r = await fetch('http://127.0.0.1:8787/readyz'); process.exit(r.ok ? 0 : 1)"]
CMD ["node", "--enable-source-maps", "apps/signaling/dist/index.js"]
