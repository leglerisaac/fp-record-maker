FROM node:20-bookworm-slim

WORKDIR /app

COPY package*.json ./

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    wget \
    python3 \
    python3-pip \
    openjdk-17-jre-headless \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m pip install --no-cache-dir music21

ARG AUDIVERIS_VERSION=5.9.0
RUN wget -O /tmp/audiveris.deb \
    "https://github.com/Audiveris/audiveris/releases/download/${AUDIVERIS_VERSION}/Audiveris-${AUDIVERIS_VERSION}-ubuntu24.04-x86_64.deb" \
  && apt-get update \
  && apt-get install -y /tmp/audiveris.deb \
  && rm -f /tmp/audiveris.deb \
  && rm -rf /var/lib/apt/lists/*

ENV AUDIVERIS_CMD=/opt/audiveris/bin/Audiveris

RUN npm install --production

COPY . .

EXPOSE 3000

CMD ["node", "server.js"]
