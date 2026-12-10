#!/bin/sh
# Download SQLancer 2.0.0 and the three libraries it needs for PostgreSQL into ./jars.
# SQLancer: MIT license. Files are checked against SHA-256 sums.
set -eu
cd "$(dirname "$0")"
mkdir -p jars/lib

fetch() { # url target sha256
  if [ -f "$2" ] && echo "$3  $2" | sha256sum -c --status; then return; fi
  curl -fsSL -o "$2" "$1"
  echo "$3  $2" | sha256sum -c --quiet
}

fetch https://github.com/sqlancer/sqlancer/releases/download/v2.0.0/sqlancer-2.0.0.jar \
  jars/sqlancer-2.0.0.jar 31467890568c020049a89010a78967d5a404fa4c7cb8822e7e808f7ea3911547
M=https://repo1.maven.org/maven2
fetch $M/com/beust/jcommander/1.82/jcommander-1.82.jar \
  jars/lib/jcommander-1.82.jar deeac157c8de6822878d85d0c7bc8467a19cc8484d37788f7804f039dde280b1
fetch $M/org/postgresql/postgresql/42.3.1/postgresql-42.3.1.jar \
  jars/lib/postgresql-42.3.1.jar 8370570857da86eb4a76dd3d8505d34bac0c18186741fa83a6820a10fa441cb4
fetch $M/org/checkerframework/checker-qual/3.5.0/checker-qual-3.5.0.jar \
  jars/lib/checker-qual-3.5.0.jar 729990b3f18a95606fc2573836b6958bcdb44cb52bfbd1b7aa9c339cff35a5a4
echo "jars ready in $(pwd)/jars"
