FROM node:20-alpine

WORKDIR /app

COPY client/package.json client/package-lock.json* ./client/
RUN cd client && npm install

COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm install --omit=dev

# CRUSHER: общий движок «Дробилки» — клиент импортирует его при сборке (алиас @crusher)
COPY server/crusher/ ./server/crusher/
COPY client/ ./client/
RUN cd client && npm run build

COPY server/ ./server/

EXPOSE 3001

WORKDIR /app/server
CMD ["node", "index.js"]
