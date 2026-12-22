# Build from the repository root:
#   docker build -f packages/sandbox-runner/Dockerfile -t cm-sandbox-runner .
FROM node:22-alpine AS base

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src
COPY packages/sandbox-runner/package.json packages/sandbox-runner/tsconfig.json ./packages/sandbox-runner/
COPY packages/sandbox-runner/src ./packages/sandbox-runner/src

RUN pnpm install --frozen-lockfile --filter @cm/sandbox-runner... \
  && pnpm --filter @cm/sandbox-runner build

FROM node:22-alpine AS runtime
WORKDIR /app

COPY --from=base /app/packages/sandbox-runner/dist/sandbox-runner.mjs ./sandbox-runner.mjs

ENV PORT=8795
ENV HOST=0.0.0.0
ENV SANDBOX_TIMEOUT_MS=10000
ENV SANDBOX_RUNNER_ID=cm-sandbox-runner-v1

EXPOSE 8795

USER node

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 8795) + "/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["node", "sandbox-runner.mjs"]
