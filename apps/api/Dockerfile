FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/api ./apps/api
RUN npm ci --workspace apps/api --include-workspace-root \
    && MIGRATION_DATABASE_URL='postgresql://build:build@127.0.0.1:5432/build' npm run prisma:generate --workspace apps/api \
    && npm run build --workspace apps/api

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/prisma.config.ts ./apps/api/prisma.config.ts
COPY --from=build /app/apps/api/prisma ./apps/api/prisma
RUN addgroup -S aspt && adduser -S aspt -G aspt
USER aspt
EXPOSE 3000
CMD ["node", "--enable-source-maps", "apps/api/dist/main.js"]
