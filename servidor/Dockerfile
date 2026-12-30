FROM node:22-bookworm-slim

# Chromium de Debian: whatsapp-web.js lo necesita y trae los codecs para enviar video.
# ffmpeg: deja los videos que sube la aplicacion en MP4 H.264/AAC, que es lo que
# WhatsApp reproduce dentro del chat.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium ffmpeg fonts-liberation fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    CHROME_PATH=/usr/bin/chromium \
    NODE_ENV=production \
    AUTH_DIR=/app/.wwebjs_auth \
    MEDIA_DIR=/app/media \
    UPLOAD_DIR=/app/media-subidos

WORKDIR /app
# npm ci instala exactamente las versiones de package-lock.json y comprueba su
# integridad: un despliegue ya no trae versiones nuevas sin revisar.
# --omit=optional deja por fuera archiver, unzipper y fs-extra, que whatsapp-web.js
# solo usa con RemoteAuth (aqui se usa LocalAuth).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund
COPY index.js ./

EXPOSE 3000
CMD ["node", "index.js"]
