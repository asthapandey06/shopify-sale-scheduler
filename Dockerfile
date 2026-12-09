# ---- build stage: full dependencies, compile the app ----
# Official Node image via Google's Docker Hub mirror (public.ecr.aws rate-limits Cloud Build).
FROM mirror.gcr.io/library/node:22-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json* ./
COPY extensions/saleahead-no-codes/package.json extensions/saleahead-no-codes/
RUN npm ci && npm cache clean --force
COPY . .
RUN npx prisma generate && npm run build

# ---- runtime stage: production dependencies only, non-root ----
FROM mirror.gcr.io/library/node:22-alpine
RUN apk add --no-cache openssl tini
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
COPY prisma ./prisma
COPY extensions/saleahead-no-codes/package.json extensions/saleahead-no-codes/
# The Prisma client is generated at build time, so the app files can stay root-owned and read-only for
# the node user (no chown: that would duplicate node_modules in another layer).
RUN npm ci --omit=dev && npx prisma generate && npm cache clean --force
COPY --from=build /app/build ./build
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
# tini forwards SIGTERM so the scheduler can finish its current pass and release locks.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["npm", "run", "docker-start"]
