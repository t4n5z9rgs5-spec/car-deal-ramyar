FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
ENV CARDEAL_DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["npm", "start"]
