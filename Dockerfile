FROM node:20-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Game content (server/data) is baked into the image: edit the files, then rebuild + redeploy.
COPY server ./server
COPY public ./public
# GM-only mode: bundle the game rules + content for the browser (public/local).
RUN node server/local-bundle.js

USER node
# Cloud Run sets PORT (8080 by default); the server reads it.
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server/index.js"]
