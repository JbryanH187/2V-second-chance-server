FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# Install dependencies for the api workspace using the root lockfile.
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
RUN npm ci --workspace api --include-workspace-root=false

COPY api api
COPY assets /app/assets
# Catalog JSON the first-start seed reads (seedItems resolves tools/catalog from the repo root, /app).
COPY tools/catalog /app/tools/catalog

WORKDIR /app/api
EXPOSE 3000
# migrate -> seed on first start (only if items is empty; SEED_ON_START=false disables) -> serve.
CMD ["npm", "run", "start:container"]
