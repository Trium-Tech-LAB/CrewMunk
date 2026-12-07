#!/bin/sh
set -eu
stage=$1
id=$2
port=$3
name=crewmunk-pilote-$id
root=/opt/$name
unit=/etc/systemd/system/$name.service
exec 9>"/run/lock/$name.lock"
flock -x 9

if ! systemctl is-active --quiet "$name.service" && [ -n "$(ss -H -ltn "sport = :$port")" ]; then
  echo "Le port du pilote est déjà occupé." >&2
  exit 1
fi
if [ -e "$root" ]; then
  if ! cmp -s "$stage/pilot.json" "$root/pilot.json" || [ ! -f "$root/server.mjs" ]; then
    echo "Un pilote différent ou incomplet occupe ce répertoire." >&2
    exit 1
  fi
  if ! cmp -s "$stage/server.mjs" "$root/server.mjs"; then
    echo "Le pilote conserve le programme installé lors de sa création." >&2
  fi
else
  if [ -e "$unit" ]; then echo "Une unité existante occupe ce nom." >&2; exit 1; fi
  tmp=$(mktemp -d "/opt/.$name.XXXXXXXX")
  trap 'rm -f "$tmp/pilot.json" "$tmp/server.mjs"; rmdir "$tmp" 2>/dev/null || true' EXIT
  install -m 0600 "$stage/pilot.json" "$tmp/pilot.json"
  install -m 0644 "$stage/server.mjs" "$tmp/server.mjs"
  chmod 0755 "$tmp"
  mv -T "$tmp" "$root"
  trap - EXIT
fi
if [ -e "$unit" ]; then
  cmp -s "$stage/$name.service" "$unit" || { echo "L’unité du pilote a changé." >&2; exit 1; }
else
  systemd-analyze verify "$stage/$name.service"
  install -m 0644 "$stage/$name.service" "$unit"
fi
systemctl daemon-reload
systemctl enable --now "$name.service"
systemctl is-enabled "$name.service"
systemctl is-active "$name.service"
