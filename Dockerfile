# 源码构建和离线打包共用同一个运行环境。
ARG NODE_IMAGE=node:24.15.0-bookworm-slim
FROM ${NODE_IMAGE} AS builder

WORKDIR /build

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY tools/package.json tools/

RUN npm ci

COPY packages/contracts packages/contracts
COPY apps/server apps/server
COPY apps/web apps/web
COPY tools tools

RUN npm run build

RUN npm ci --omit=dev --omit=optional --ignore-scripts -w @service-router/server -w @service-router/tools -w @service-router/contracts

FROM ${NODE_IMAGE} AS base

WORKDIR /app

ENV NODE_ENV=production \
    SR_CONFIG_PATH=/app/config/config.yaml \
    SR_DATA_DIR=/app/data \
    SR_BACKUP_DIR=/app/backup \
    SR_SECRETS_DIR=/run/secrets \
    SR_WEB_DIST_DIR=/app/apps/web/dist \
    SR_HOST=0.0.0.0 \
    SR_PORT=8443 \
    SR_TLS_ENABLED=true

USER 10001:10001

EXPOSE 8443

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const mod=require(process.env.SR_TLS_ENABLED==='true'?'node:https':'node:http'); const req=mod.get({hostname:'127.0.0.1',port:Number(process.env.SR_PORT||8443),path:'/readyz',rejectUnauthorized:false},res=>process.exit(res.statusCode===200?0:1)); req.on('error',()=>process.exit(1));"

CMD ["node", "apps/server/dist/src/main.js"]

# 打包脚本只传入编译产物和纯 JS 生产依赖，构建容器无需联网。
FROM base AS offline
COPY app/ /app/

# 默认的 docker build 仍然支持直接从项目源码构建。
FROM base AS runtime
COPY --from=builder /build/package.json ./
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/packages/contracts/package.json ./packages/contracts/
COPY --from=builder /build/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /build/apps/server/package.json ./apps/server/
COPY --from=builder /build/apps/server/dist/src ./apps/server/dist/src
COPY --from=builder /build/apps/web/dist ./apps/web/dist
COPY --from=builder /build/tools/package.json ./tools/
COPY --from=builder /build/tools/dist/cli.js ./tools/dist/cli.js
