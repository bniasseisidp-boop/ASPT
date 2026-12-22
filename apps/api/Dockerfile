FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/api ./apps/api
RUN npm ci --workspace apps/api --include-workspace-root && npm run build --workspace apps/api

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/prisma ./apps/api/prisma
RUN addgroup -S aspt && adduser -S aspt -G aspt
USER aspt
EXPOSE 3000
CMD ["node", "--enable-source-maps", "apps/api/dist/main.js"]
