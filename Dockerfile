FROM node:24-alpine

# bzip2 unpacks Valve's .dem.bz2 downloads; tini passes `docker stop` through so the bot logs off cleanly.
RUN apk add --no-cache bzip2 tini

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src

ENV NODE_ENV=production \
    DATA_DIR=/data \
    DEMOS_DIR=/demos \
    LISTEN_HOST=0.0.0.0 \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

RUN mkdir -p /data /demos && chown node:node /data /demos
USER node
VOLUME ["/data", "/demos"]
EXPOSE 8730

ENTRYPOINT ["/sbin/tini", "--", "node", "src/main.ts"]
CMD ["run"]
