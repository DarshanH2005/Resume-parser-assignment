FROM node:24-bookworm-slim AS node-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --omit=dev --workspace=@resume/api

FROM ghcr.io/astral-sh/uv:0.11.2 AS uv

FROM python:3.13-slim-bookworm AS python-base

FROM python-base AS python-deps
WORKDIR /app
COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-cache --no-python-downloads

FROM python-base AS worker
ENV NODE_ENV=production \
    PARSER_PYTHON=/app/.venv/bin/python \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 worker \
    && useradd --uid 10001 --gid 10001 --create-home worker

WORKDIR /app
COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=node-deps /app/node_modules ./node_modules
COPY --from=python-deps /app/.venv ./.venv
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/src/ ./apps/api/src/
COPY parser/extract.py ./parser/extract.py

USER 10001:10001
STOPSIGNAL SIGTERM
CMD ["node", "apps/api/src/worker.js"]
