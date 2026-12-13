# Multi-stage Dockerfile för St Peters Församling – Leverantörsfakturasystem
FROM node:22-slim AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4500
ENV UPLOAD_DIR=/var/data/uploads

COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY server ./server
COPY db ./db

RUN mkdir -p /var/data/uploads
EXPOSE 4500

CMD ["node", "server/index.js"]
