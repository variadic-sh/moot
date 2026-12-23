FROM node:24-slim AS base
# pg_dump, from PostgreSQL's own packages, for the nightly backup. It has to be as new as the server.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && apt-get install -y --no-install-recommends postgresql-client-19 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# The SQL is checked against a real database while it is built in. This one is made for that and left behind here.
FROM base AS build
ENV LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-19 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN pg_ctlcluster 19 main start \
 && su postgres -c 'createuser -s root && createdb build' \
 && export DATABASE_URL='postgresql://root@/build?host=/var/run/postgresql' \
    BETTER_AUTH_URL=http://localhost BETTER_AUTH_SECRET=only-for-this-build-0123456789abcdef \
 && npm run migrate && npm run build && npm prune --omit=dev

FROM base
COPY --from=build /app ./
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "dist/server.js"]
