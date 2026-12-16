FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:8e275ae10c1e25bad09a33afd15ae38a96fb8c7b7183b3a158a35d58e4dd46da AS dotnet

FROM node:22-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6

RUN apt-get update && apt-get install -y --no-install-recommends bash git ripgrep fd-find ca-certificates python3 make g++ pkg-config \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/zuse-tools
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# Keep the browser out of Harbor's shared Pi runtime and lockfile.
RUN npm install --prefix /opt --ignore-scripts --no-audit --no-fund playwright-core@1.65.2 && npm cache clean --force
RUN apt-get update && apt-get install -y --no-install-recommends chromium-headless-shell fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
# Keep toolchains in shared image layers so offline sessions need no installer.
RUN apt-get update && apt-get install -y --no-install-recommends \
    openjdk-21-jdk-headless golang-go rustc cargo libicu76 libssl3t64 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dotnet /usr/share/dotnet /usr/share/dotnet
ENV DOTNET_ROOT=/usr/share/dotnet PATH="/usr/share/dotnet:${PATH}" \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_GENERATE_ASPNET_CERTIFICATE=false

RUN apt-get update && apt-get install -y --no-install-recommends openssl curl python3-venv python3-pip maven \
    && rm -rf /var/lib/apt/lists/*
COPY executor.ts cleanup.ts github-import.ts review.ts dependencies.ts browser.ts shell.ts proxy.ts egress.ts limits.ts ./
RUN mkdir -p /workspace/node_modules /workspace/.next && chown -R 1000:1000 /workspace

ENV HOME=/tmp PI_OFFLINE=1 MAVEN_OPTS="-Duser.home=/tmp"
USER 1000:1000
WORKDIR /workspace
CMD ["sleep", "infinity"]
