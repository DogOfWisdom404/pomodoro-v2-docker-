#!/usr/bin/env sh
# Creates secrets/db_password.txt and secrets/jwt_secret.txt with random values.
# Existing files are NOT overwritten (a database keeps the password it was created with).
set -e
cd "$(dirname "$0")/.."
mkdir -p secrets
gen() { head -c 48 /dev/urandom | base64 | tr -d '/+=\n' | cut -c1-40; }
for name in db_password jwt_secret; do
  if [ -f "secrets/$name.txt" ]; then
    echo "secrets/$name.txt already exists - keeping it"
  else
    gen > "secrets/$name.txt"
    echo "created secrets/$name.txt"
  fi
done
