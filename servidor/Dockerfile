FROM node:22-bookworm-slim

# Chromium de Debian: whatsapp-web.js lo necesita y trae los codecs para enviar video.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    CHROME_PATH=/usr/bin/chromium \
    NODE_ENV=production \
    AUTH_DIR=/app/.wwebjs_auth \
    MEDIA_DIR=/app/media

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY index.js ./

EXPOSE 3000
CMD ["node", "index.js"]
