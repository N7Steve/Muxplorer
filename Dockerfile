# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@11.25.0
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm build
RUN pnpm --filter @muxplorer/api --prod deploy --legacy /production

FROM debian:bookworm-slim AS tools
RUN apt-get update && apt-get install -y --no-install-recommends build-essential pkg-config curl ca-certificates xz-utils libssl-dev libexpat1-dev libavcodec-dev zlib1g-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /build
ARG TARGETARCH
ARG SEVENZIP_VERSION=26.05
ARG SEVENZIP_SHA256=22cf82fcc6eb7474f1d5bb4f02c0f8ebd573a718089d6833dc30f8350a3b232e
RUN test "$TARGETARCH" = amd64 && curl -fL "https://github.com/ip7z/7zip/releases/download/${SEVENZIP_VERSION}/7z${SEVENZIP_VERSION%%.*}${SEVENZIP_VERSION##*.}-linux-x64.tar.xz" -o 7zip.tar.xz && echo "$SEVENZIP_SHA256  7zip.tar.xz" | sha256sum -c - && mkdir sevenzip && tar -xJf 7zip.tar.xz -C sevenzip
# 2.0.0 crashes when opening Blu-ray ISOs/folders on Linux; 2.1.0 fixes it.
ARG MAKEMKV_VERSION=2.1.0
ARG MAKEMKV_OSS_SHA256=352123e47030b2445817900f4553940935e973490831e5bae10dc724903f3161
ARG MAKEMKV_BIN_SHA256=4f8b9d23bca6721193faf65be88acfa02513a7a683cb4deaf87cf17170c51b79
# A version moves to old/ when the next one appears, and its former address then redirects to the
# new version: try both and accept only the pinned files.
RUN fetch() { for base in download/old download; do curl --retry 3 -fsSL "https://www.makemkv.com/$base/makemkv-$1-${MAKEMKV_VERSION}.tar.gz" -o "$1.tar.gz" && echo "$2  $1.tar.gz" | sha256sum -c - && return 0; done; return 1; }; fetch oss "$MAKEMKV_OSS_SHA256" && fetch bin "$MAKEMKV_BIN_SHA256" && tar -xzf oss.tar.gz && tar -xzf bin.tar.gz
RUN cd makemkv-oss-${MAKEMKV_VERSION} && ./configure --disable-gui --prefix=/usr && make -j2 && make install DESTDIR=/install
# Repackage the unchanged Linux binary + data + EULA under the explicit Linux-package exception.
RUN mkdir -p /install/usr/bin /install/usr/share/MakeMKV /licenses && install -m 0755 makemkv-bin-${MAKEMKV_VERSION}/bin/amd64/makemkvcon /install/usr/bin/makemkvcon && cp makemkv-bin-${MAKEMKV_VERSION}/src/share/* /install/usr/share/MakeMKV/ && cp makemkv-bin-${MAKEMKV_VERSION}/src/eula_en_linux.txt /licenses/makemkv.txt && cp makemkv-oss-${MAKEMKV_VERSION}/License.txt /licenses/makemkv-oss.txt && cp makemkv-oss-${MAKEMKV_VERSION}/mmccextr/License.txt /licenses/mmccextr.txt && cp sevenzip/License.txt /licenses/7zip.txt
COPY docker/rename.c docker/sandbox.c ./
RUN cc -O2 -Wall -Wextra -Werror rename.c -o /install/usr/bin/mux-rename && cc -O2 -Wall -Wextra -Werror sandbox.c -o /install/usr/bin/mux-sandbox
ARG MKVTOOLNIX_VERSION=103.0-0~debian12bunkus01
ARG MKVTOOLNIX_SHA256=0b5d6ad3ad129d5df1d8eb6075826430e51bf1008d6a1e0fcfab4bdc5fc1307e
RUN curl --retry 3 -fL "https://mkvtoolnix.download/debian/pool/bookworm/main/m/mkvtoolnix/mkvtoolnix_${MKVTOOLNIX_VERSION}_amd64.deb" -o mkvtoolnix.deb && echo "$MKVTOOLNIX_SHA256  mkvtoolnix.deb" | sha256sum -c -

FROM debian:bookworm-slim AS jdownloader
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl openjdk-17-jre-headless && rm -rf /var/lib/apt/lists/*
WORKDIR /build
# Change this value to refresh the bundled copy; running containers update themselves.
ARG JD_SEED=2026-12-24
COPY docker/jdownloader-install.sh ./
RUN bash ./jdownloader-install.sh

FROM node:24-bookworm-slim AS production
LABEL org.opencontainers.image.source="https://github.com/N7Steve/Muxplorer" \
      org.opencontainers.image.title="Muxplorer"
COPY --from=tools /build/mkvtoolnix.deb /tmp/mkvtoolnix.deb
COPY --from=tools /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN sed -i 's,http://deb.debian.org,https://deb.debian.org,g' /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends /tmp/mkvtoolnix.deb mediainfo openjdk-17-jre-headless ca-certificates libavcodec59 libexpat1 libssl3 zlib1g tini && rm /tmp/mkvtoolnix.deb && rm -rf /var/lib/apt/lists/*
COPY --from=tools /install/ /
COPY --from=tools /build/sevenzip/7zz /usr/local/bin/7zz
COPY --from=tools /licenses/ /app/licenses/
COPY --from=jdownloader /install/app/jdownloader/ /app/jdownloader/
COPY --from=jdownloader /licenses/jdownloader/ /app/licenses/jdownloader/
RUN ldconfig && mkdir -p /config/makemkv/.MakeMKV /config/jd2 /data/downloads /data/plex && chown -R 1000:1000 /config
WORKDIR /app
COPY --from=build /production/ ./api/
COPY --from=build /src/apps/web/dist/browser/ ./web/
ENV NODE_ENV=production PORT=8098 CONFIG_DIR=/config DOWNLOADS_ROOT=/data/downloads PLEX_ROOT=/data/plex WEB_DIR=/app/web MAKEMKV_HOME=/config/makemkv JDOWNLOADER_HOME=/app/jdownloader TZ=Europe/Madrid LANG=C.UTF-8 LC_ALL=C.UTF-8
USER 1000:1000
RUN test -x /usr/bin/makemkvcon && makemkvcon -r --noscan --cache=1 info disc:9999 > /tmp/makemkv-check.txt 2>&1; result=$?; case "$result" in 0|1|10|253) ;; *) cat /tmp/makemkv-check.txt; exit 1 ;; esac; grep -q 'MakeMKV v' /tmp/makemkv-check.txt && rm /tmp/makemkv-check.txt
EXPOSE 8098
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "api/dist/main.js"]
