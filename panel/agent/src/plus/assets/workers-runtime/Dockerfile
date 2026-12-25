# DockPanel Plus - Workers runtime (miniflare/workerd supervisor)
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

ARG NPM_REGISTRY=https://registry.npmmirror.com

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    WRANGLER_SEND_METRICS=false \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    DPPLUS_DATA_DIR=/data

# workerd refuses to start without a system CA store, and the slim base image
# ships none. Export the Mozilla roots bundled with Node instead of installing
# the ca-certificates package, so the build needs no apt mirror.
RUN if [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then \
      mkdir -p /etc/ssl/certs \
      && node -e "require('fs').writeFileSync('/etc/ssl/certs/ca-certificates.crt', require('tls').rootCertificates.join('\n') + '\n')" \
      && ln -sf /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem; \
    fi

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --registry="${NPM_REGISTRY}" \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/* \
    && node -e "import('miniflare').then(()=>import('esbuild')).then(()=>console.log('deps ok'))"

COPY server.mjs cf-deploy.mjs ./

# /data is the panel's bind mount; build/, state/ and logs/ inside it must be
# writable by uid 1000 (the stock "node" user of the base image).
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8787 8788

CMD ["node", "/app/server.mjs"]
