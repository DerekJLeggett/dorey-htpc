# The public drive: build the page, then serve it with the dependency-free host.
#
# The vendored sources in `drive/src/app` are committed, so this needs no
# TheDorey checkout — the context is exactly this directory.
#
#   docker build -t drive .
#   docker run --rm -p 8090:8090 -e AZ511_API_KEY=… drive
#
# Without AZ511_API_KEY the page draws the road and says the traffic feed is not
# configured; the favicon proxy still works.
FROM node:22-alpine AS build
WORKDIR /app/drive
COPY drive/package.json drive/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY drive/ ./
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY host/ ./
COPY --from=build /app/drive/dist/drive/browser ./dist/drive/browser
ENV PORT=8090 \
    HOST=0.0.0.0 \
    DRIVE_DIST=/app/dist/drive/browser \
    NODE_ENV=production
EXPOSE 8090
CMD ["node", "server.mjs"]
