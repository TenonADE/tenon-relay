FROM node:24-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.30.1
COPY package.json pnpm-lock.yaml tsconfig.json ./
# @tenonade/protocol 只供测试使用，镜像里没有它的源码，链接悬空不影响构建。
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production TENON_RELAY_HOST=0.0.0.0
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY admin ./admin
COPY LICENSE NOTICE ./
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 8787 3478/udp
HEALTHCHECK CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.TENON_RELAY_PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
