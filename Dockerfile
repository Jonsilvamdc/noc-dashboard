# syntax=docker/dockerfile:1

FROM node:20-alpine

WORKDIR /app

# Instala apenas as dependências de produção.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

# Copia o restante do código da aplicação.
COPY . .

ENV NODE_ENV=production

# A porta é definida via variável de ambiente PORT (padrão 3000).
# O EXPOSE abaixo é apenas documentacional — Coolify/Docker respeitam PORT.
EXPOSE 3000

CMD ["npm", "start"]
