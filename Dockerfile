FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
ENV NODE_OPTIONS=--max-old-space-size=384
ENV CARDEAL_DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["npm", "start"]
