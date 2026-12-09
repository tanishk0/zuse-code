FROM node:22-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6
RUN apt-get update && apt-get install -y --no-install-recommends bash git ripgrep fd-find ca-certificates && ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY sum.mjs sum.test.mjs ./
RUN git init -q && git add . && git -c user.name=Eval -c user.email=eval@example.invalid commit -qm baseline
