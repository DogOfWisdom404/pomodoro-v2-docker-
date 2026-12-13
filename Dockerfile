# ---- Frontend image (nginx) ----
# nginx serves the static files and proxies /api to the backend service.
FROM nginx:alpine

# Our site configuration (static files + /api reverse proxy).
COPY nginx/default.conf /etc/nginx/conf.d/default.conf

# The static site itself (index.html, style.css, script.js, assets/).
# Files that must not end up in the image are listed in .dockerignore.
COPY . /usr/share/nginx/html

EXPOSE 80

# Lets Docker/Swarm detect a frozen nginx and restart that replica.
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1
