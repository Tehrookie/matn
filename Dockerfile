# Runtime provisioning is separate: see Dockerfile.runtime and docs/agents/docker-retention.md.
# This accepted image is a required, pinned local runtime asset; ordinary app builds
# inherit its model/package layers and never download or COPY model payloads.
ARG RUNTIME_BASE_IMAGE=personal-platform:runtime-61af3ee-9888ff14@sha256:9888ff14b599462ac6afa81e661c8a9fabd3e2ec5b3ace6f80ba32195498be73
FROM ${RUNTIME_BASE_IMAGE} AS build
USER root
ENV NODE_ENV=development
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /app
RUN apt-get update \
    && apt-get install --no-install-recommends -y build-essential \
    && rm -rf /var/lib/apt/lists/*
# Remove inherited compiled/dependency files before installing this source revision.
RUN rm -rf /app/dist /app/node_modules
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY scripts ./scripts
RUN /opt/pypdf/bin/python -m pip install --no-deps --require-hashes --no-cache-dir \
      --target /opt/youtube-media -r scripts/youtube-media.requirements.txt
COPY src ./src
COPY tests ./tests
RUN cc -O2 -Wall -Wextra -o /usr/local/bin/pdf-inspection-sandbox src/execution/sandbox-launcher.c
RUN npm run build
# Preserve the real kernel and model verification from the provisioning build.
RUN cc -O2 -Wall -Wextra -DSURYA_OCR_SCRIPT='"/app/tests/acceptance/surya-network-regression.py"' \
      -o /tmp/surya-network-test src/execution/sandbox-launcher.c \
    && /tmp/surya-network-test surya-ocr Quality /tmp/input.pdf /tmp/surya-network.json /tmp/output.pdf /tmp/surya-usage.json \
    && /opt/pypdf/bin/python /app/dist/tests/acceptance/surya-serialization-regression.py
RUN /opt/pypdf/bin/python -c 'import sys; sys.path.insert(0,"/app/dist/src/execution/adapters"); from pathlib import Path; from bge_rerank import verify_model; verify_model(Path("/opt/bge-models/bge-reranker-v2-m3"))'
RUN /opt/pypdf/bin/python -c 'import sys; sys.path.insert(0,"/app/dist/src/execution/adapters"); from pathlib import Path; from minilm_rerank import verify_model; verify_model(Path("/opt/minilm-models/minilm-l6"))'

FROM ${RUNTIME_BASE_IMAGE} AS runtime
USER root
ENV NODE_ENV=production
WORKDIR /app
RUN rm -rf /app/dist /app/node_modules
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /usr/local/bin/pdf-inspection-sandbox /usr/local/bin/pdf-inspection-sandbox
COPY --from=build /opt/youtube-media /opt/youtube-media
COPY --chmod=755 scripts/youtube-media.sh /usr/local/bin/matn-youtube-media
COPY --from=build /app/dist ./dist
RUN /opt/pypdf/bin/python /app/dist/src/execution/adapters/surya_pdf.py --runtime-probe
USER node
CMD ["node", "dist/src/api/main.js"]
