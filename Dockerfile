FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm dashboard:typecheck && pnpm dashboard:build && pnpm build

FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/adapters/resend/package.json packages/adapters/resend/package.json
COPY packages/adapters/brevo/package.json packages/adapters/brevo/package.json
RUN pnpm install --prod --frozen-lockfile

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
RUN mkdir -p /data /backups && chown node:node /data /backups && chmod 700 /backups
COPY --from=dependencies /app /app
COPY --from=build /app/apps/api/dist /app/apps/api/dist
COPY --from=build /app/apps/api/dashboard/dist /app/apps/api/dashboard/dist
COPY --from=build /app/packages/core/dist /app/packages/core/dist
COPY --from=build /app/packages/adapters/resend/dist /app/packages/adapters/resend/dist
COPY --from=build /app/packages/adapters/brevo/dist /app/packages/adapters/brevo/dist
# Development workspaces export TS source; the production manifest exports only compiled JS/types.
RUN node -e "const fs=require('node:fs');for(const dir of ['packages/core','packages/adapters/resend','packages/adapters/brevo']){const p=dir+'/package.json',j=JSON.parse(fs.readFileSync(p));j.exports=j.publishConfig.exports;delete j.devDependencies;delete j.scripts;fs.writeFileSync(p,JSON.stringify(j))}"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
WORKDIR /app/apps/api
CMD ["node","dist/server.js"]
