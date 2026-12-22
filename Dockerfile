# syntax=docker/dockerfile:1
FROM node:20-slim

# Evitar la descarga manual de Chromium por parte de Puppeteer durante el build
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Configurar NODE_ENV a desarrollo durante el build y forzar IPv4 primero para evitar ECONNRESET en Contabo/Docker
ENV NODE_ENV=development
ENV NODE_OPTIONS="--dns-result-order=ipv4first"

ARG DEBIAN_FRONTEND=noninteractive

# 1. Instalar dependencias del sistema con caché persistente de BuildKit y sin paquetes de escritorio innecesarios
RUN rm -f /etc/apt/apt.conf.d/docker-clean; \
    echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    curl \
    wget \
    chromium

# 1.1 Copiar librerías nativas de Dahua a /usr/lib y /usr/local/lib y actualizar caché del linker
COPY libs/linux-x64/*.so /usr/lib/
COPY libs/linux-x64/*.so /usr/local/lib/
RUN ldconfig /usr/lib /usr/local/lib || true

# 2. Crear directorio de trabajo
WORKDIR /app

# 3. Copiar archivos de dependencias primero para aprovechar la caché de Docker
COPY package*.json ./

# 4. Blindar npm contra micro-cortes de red (ECONNRESET): limitar sockets concurrentes y aumentar timeouts/reintentos
RUN npm config set fetch-retries 10 && \
    npm config set fetch-retry-mintimeout 20000 && \
    npm config set fetch-retry-maxtimeout 120000 && \
    npm config set fetch-timeout 300000 && \
    npm config set maxsockets 6 && \
    npm config set loglevel warn

# 5. Instalar dependencias con caché persistente /root/.npm en el VPS y bucle de reintento seguro
RUN --mount=type=cache,target=/root/.npm \
    set -eux; \
    for attempt in 1 2 3; do \
      (npm ci --include=dev --prefer-offline --ignore-scripts --no-audit --no-fund || \
       npm install --include=dev --prefer-offline --ignore-scripts --no-audit --no-fund) && break; \
      echo "Reintentando descarga npm ($attempt/3)..."; \
      sleep 5; \
    done

# 6. Copiar el resto de archivos del código fuente
COPY . .

# 7. Compilar TypeScript
RUN npm run build

# 8. Eliminar dependencias de desarrollo para aligerar la imagen final
RUN npm prune --omit=dev --ignore-scripts

# 9. Copiar el archivo de Firebase si existe (opcional con truco de wildcard)
COPY package.json *-firebase-adminsdk-*.json ./

# Configurar NODE_ENV a producción para tiempo de ejecución y LD_LIBRARY_PATH para Dahua NetSDK
ENV NODE_ENV=production
ENV LD_LIBRARY_PATH=/app/libs/linux-x64:${LD_LIBRARY_PATH:-}

EXPOSE 3000 10300 9008

# Healthcheck para Coolify
HEALTHCHECK --interval=10s --timeout=5s --start-period=180s --retries=12 CMD curl -f http://127.0.0.1:10000/ || curl -f http://127.0.0.1:3000/ || exit 1

CMD ["npm", "run", "start:prod"]
