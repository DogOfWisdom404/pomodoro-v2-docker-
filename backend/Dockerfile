# ---- Backend image (Node.js API) ----
# Small Alpine-based Node image keeps the final image lightweight.
FROM node:18-alpine

# All app files live in /app inside the container.
WORKDIR /app

# Copy only the dependency manifests first: Docker caches this layer, so
# `npm install` is re-run only when package*.json changes, not on every code edit.
COPY package*.json ./
RUN npm ci --omit=dev

# Now copy the application source (node_modules is excluded by .dockerignore).
COPY . .

# Never run as root inside the container: the official image ships a "node" user.
USER node

EXPOSE 3000

# Swarm/Compose use this to know whether a replica is actually healthy
# (it also checks that the database is reachable).
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/health || exit 1

CMD ["node", "server.js"]
