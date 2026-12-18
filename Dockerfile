FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --chown=node:node . .

USER node

ENV PORT=8080 \
    HOST=0.0.0.0 \
    TORRENTIO_BASE=https://torrentio.strem.fun \
    TORRENTIO_PATH_PREFIX=qualityfilter=threed,480p,scr,cam,unknown \
    TORRSERVER_URL=http://127.0.0.1:8090 \
    TORRSERVER_INTERNAL_URL=http://127.0.0.1:8090 \
    TORRSERVER_POLL_INTERVAL_MS=100 \
    STREAM_PREFETCH_COUNT=1 \
    STREAM_INFER_ORIGINAL_LANGUAGE=true \
    STREAM_RESULT_WAIT_MS=10000 \
    STREAM_LANGUAGE_FALLBACK_ONLY=false

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/manifest.json').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
