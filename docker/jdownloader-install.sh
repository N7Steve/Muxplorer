#!/usr/bin/env bash
# Installs the official, unmodified JDownloader 2 with its own updater and verifies that it
# starts headless and answers its local API. The image ships this copy only as a seed: at
# run time JDownloader lives in /config/jd2 and keeps itself up to date.
set -euo pipefail

target=/install/app/jdownloader
work=/build/jd2
mkdir -p "$work/cfg" "$target"
cd "$work"
curl --retry 5 --retry-all-errors -fsSL https://installer.jdownloader.org/JDownloader.jar -o JDownloader.jar ||
  curl --retry 5 --retry-all-errors -fsSL http://installer.jdownloader.org/JDownloader.jar -o JDownloader.jar
echo '{"deprecatedapienabled":true,"deprecatedapilocalhostonly":true,"deprecatedapiport":3128,"headlessmyjdownloadermandatory":false,"externinterfaceenabled":false}' \
  > cfg/org.jdownloader.api.RemoteAPIConfig.json

api() { curl -fsS -m 5 "http://127.0.0.1:3128/$1"; }

# The bootstrap exits after every update step: start it until there is nothing left to install.
ready=
for _ in 1 2 3 4 5 6; do
  java -Djava.awt.headless=true -Duser.home="$work" -Xmx512m -jar JDownloader.jar -norestart > run.log 2>&1 &
  pid=$!
  for _ in $(seq 1 150); do
    sleep 2
    kill -0 "$pid" 2> /dev/null || break
    if api jd/version > version.json 2> /dev/null; then
      ready=1
      break
    fi
  done
  if [ -n "$ready" ]; then
    hosts=$(api accountsV2/listPremiumHoster | tr ',' '\n' | wc -l)
    api system/exitJD > /dev/null || true
    wait "$pid" || true
    test "$hosts" -ge 500
    break
  fi
  wait "$pid" || true
done
if [ -z "$ready" ]; then
  tail -n 60 run.log
  exit 1
fi

for entry in Core.jar JDownloader.jar build.json extensions java jd libs licenses license.txt themes translations update; do
  [ -e "$entry" ] && cp -a "$entry" "$target/"
done
test -s "$target/Core.jar"
mkdir -p /licenses/jdownloader
cp -a licenses/. license.txt /licenses/jdownloader/
