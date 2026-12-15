# syntax=docker/dockerfile:1
FROM node:26.13.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM node:26.13.0-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Correctifs Alpine parus depuis l'image de base. MAJ_PAQUETS (horodatage) relance l'étape malgré
# le cache : maj-images sur le VPS, esr-rebuild.sh à chaque déploiement.
ARG MAJ_PAQUETS=
RUN apk upgrade --no-cache
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
CMD ["node", "dist/src/index.js"]
