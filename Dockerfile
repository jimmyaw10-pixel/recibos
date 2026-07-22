# Imagen oficial con Chromium y dependencias listas
FROM mcr.microsoft.com/playwright:v1.50.1-jammy

WORKDIR /app

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY public ./public
COPY pagos ./pagos

# Railway asigna PORT automáticamente
EXPOSE 3000

CMD ["npm", "start"]
