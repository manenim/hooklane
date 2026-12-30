FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json .
COPY src src
RUN npm run build && npm prune --omit=dev
FROM node:24-bookworm-slim AS runtime
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY schema.sql telemetry.cjs ./
COPY public public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3300
USER node
EXPOSE 3300
CMD ["node","dist/main.js"]
FROM runtime AS sandbox
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-common && echo 'create_main_cluster = false' >> /etc/postgresql-common/createcluster.conf && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-15 && rm -rf /var/lib/apt/lists/*
ENV PATH="/usr/lib/postgresql/15/bin:${PATH}" DEMO=1
COPY sandbox.sh ./
USER node
CMD ["bash","sandbox.sh"]
