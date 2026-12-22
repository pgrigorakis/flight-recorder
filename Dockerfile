FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app

COPY --chown=1000:1000 server.mjs ./
COPY --chown=1000:1000 lib ./lib
COPY --chown=1000:1000 public ./public

USER 1000:1000

EXPOSE 4317

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4317/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server.mjs", "--home", "/home-data", "--host", "0.0.0.0", "--allow-remote", "--port", "4317"]
