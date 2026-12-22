# Self-contained Public Weekend CTF ("Poison the Room") image.
# Build from repository root:
#   docker build -f packages/ph-demo/Dockerfile -t cm-poison-ctf .
# Run locally:
#   docker run --rm -p 8080:8080 cm-poison-ctf

FROM node:22-alpine AS builder
RUN corepack enable
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY bench ./bench
COPY packages/shared ./packages/shared
COPY packages/ui-tokens ./packages/ui-tokens
COPY packages/client-core ./packages/client-core
COPY packages/demo-site ./packages/demo-site
COPY packages/ph-demo ./packages/ph-demo

RUN pnpm install --frozen-lockfile --filter @cm/ph-demo...
RUN pnpm --filter @cm/ph-demo build

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
ENV TRUST_PROXY=1

COPY --chown=node:node packages/ph-demo/package.json ./packages/ph-demo/package.json
COPY --chown=node:node --from=builder /repo/packages/ph-demo/dist ./packages/ph-demo/dist
COPY --chown=node:node packages/ph-demo/src/styles.css ./packages/ph-demo/src/styles.css
COPY --chown=node:node packages/ph-demo/assets ./packages/ph-demo/assets

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz | grep -q '"exposed":0' || exit 1

CMD ["node", "packages/ph-demo/dist/cli.mjs"]
