FROM node:24-bookworm-slim
WORKDIR /app
RUN corepack enable && mkdir -p /data && chown node:node /data
COPY . .
RUN pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm dashboard:typecheck && pnpm dashboard:build
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
WORKDIR /app/apps/api
# Run the Node process directly as PID 1 so SIGTERM reaches Fastify's graceful shutdown.
CMD ["node","--import","tsx","src/server.ts"]
