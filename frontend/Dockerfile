# Dev image (Vite dev server with HMR; source is bind-mounted by compose).
# Same pinned base as Dockerfile.prod's build stage — see the note there.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
# node:22-alpine as of 2026-12-02

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

EXPOSE 5173

CMD ["npm", "run", "dev"]
