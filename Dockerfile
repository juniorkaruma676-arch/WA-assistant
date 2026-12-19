
FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data
ENV PUPPETEER_CACHE_DIR=/opt/puppeteer

WORKDIR /app

# Install MJK Assistant dependencies.
RUN npm install --no-save --no-package-lock \
    express \
    github:NginxL/whatsapp-web.js#89d0ae9 \
    qrcode \
    @google/genai \
    dotenv \
    puppeteer@24.38.0

# Install Chrome and the Linux libraries it needs.
RUN npx puppeteer browsers install chrome --install-deps

# Copy the existing application.
COPY server.js /app/server.js

# Create the persistent-data mount directory.
RUN mkdir -p /data

EXPOSE 3000

CMD ["node", "server.js"]
