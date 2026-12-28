# The bundle is built with Bun and runs on Node, so the image carries no Bun, no TypeScript and
# no node_modules: one JavaScript file plus the Swift source of the menu bar helper. Both bases
# are pinned by the digest of the tag's multi-platform index, so a build gets the same base on
# linux/amd64 and linux/arm64 and the tag is a label only. To upgrade: change the tag in the FROM
# lines and take the new digest from
#   docker buildx imagetools inspect oven/bun:<tag>
#   docker buildx imagetools inspect node:<tag>-slim
#
# The build stage runs on the machine that builds (BUILDPLATFORM); its output is plain
# JavaScript, so the build itself needs no emulation. The runtime stage's RUN steps below run
# under the target platform instead, so an arm64 build made on an amd64 machine emulates them.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
RUN bun scripts/build.ts

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production \
    OUTLINESYNC_CONFIG=/config/config.yaml
COPY --from=build /app/dist ./dist
# The runtime's Node must meet the floor the bundle checks; a bad re-pin fails the build, not the run.
RUN ["node", "dist/index.js", "version"]
COPY config.example.yaml ./config.example.yaml

# The node user comes with the base image and keeps its id across rebuilds, so a /data volume
# keeps its owner; files the container writes into a mounted folder are readable without root.
RUN mkdir /config /data /logs \
 && chown node:node /config /data /logs \
 && chmod 700 /config /data /logs
USER node
EXPOSE 48127
# The slim image has no curl, so a short-lived Node process asks the app. The port is the one the
# config must keep inside the container (see DOCKER.md).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:48127/health').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["node", "dist/index.js"]
CMD ["start"]
