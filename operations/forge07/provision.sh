#!/usr/bin/env bash
# Crewmunk FORGE07 - private pilot provisioner
# On the pilot Mac, build the project first and use the delegated GitLab read_repository token.
#   CREWMUNK_FORGE07_SSH_HOST=alias-ssh bash operations/forge07/provision.sh prepare
# Alternatively, point CREWMUNK_FORGE07_SSH_CONFIG at a private JSON file with an sshHost field.
#   bash operations/forge07/provision.sh tunnel
#   bash operations/forge07/provision.sh activate
#   bash operations/forge07/provision.sh manifest github /path/to/private/mandate.json
#   bash operations/forge07/provision.sh manifest gitlab /path/to/private/mandate.json
# The HTTPS client verifies the server against guard-ca.pem and sends the token for that forge.
set -euo pipefail
umask 077
die() { echo "$*" >&2; exit 1; }
forges=(github gitlab)
action=${1:-}

remote_install() {
  local stage=$1 forge=${2:-} etc=/etc/crewmunk-forge07 app=/opt/crewmunk-forge07
  local marker='Crewmunk FORGE07 v2' name state unit dir port item path release previous next installed desired
  exec 9>/run/lock/crewmunk-forge07-provision.lock
  flock -x 9
  if [[ -e "$etc" || -L "$etc" ]]; then
    [[ -d "$etc" && ! -L "$etc" && -f "$etc/.owner" && ! -L "$etc/.owner" &&
       $(stat -c '%u:%g:%a' "$etc") == 0:0:755 && $(cat "$etc/.owner") == "$marker" ]] ||
      die "Collision du répertoire de configuration FORGE07."
  else
    [[ "$action" == _prepare ]] || die "Préparation du VPS requise."
    [[ ! -e "$app" && ! -L "$app" ]] || die "La destination des binaires est déjà occupée."
    for name in crewmunk-forge07-{github,gitlab}; do
      if getent passwd "$name" >/dev/null || getent group "$name" >/dev/null; then
        die "Un nom de compte FORGE07 est déjà pris."
      fi
      [[ ! -e "/var/lib/$name" && ! -L "/var/lib/$name" &&
         $(systemctl show "$name.service" -p LoadState --value) == not-found ]] ||
        die "Un état ou une unité FORGE07 existe déjà."
    done
    [[ -z $(ss -H -lnt '( sport = :19471 or sport = :19472 )') ]] || die "Un port FORGE07 est occupé."
    install -d -m 0755 "$etc"
    printf '%s\n' "$marker" > "$etc/.owner"
  fi

  if [[ "$action" == _prepare ]]; then
    install -d -m 0755 "$app" "$app/releases"
    for forge in "${forges[@]}"; do
      name=crewmunk-forge07-$forge; state=/var/lib/$name; dir=$etc/$forge
      if ! getent passwd "$name" >/dev/null; then
        useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin "$name"
      fi
      [[ $(getent passwd "$name" | cut -d: -f6,7) == "$state:/usr/sbin/nologin" &&
         $(id -gn "$name") == "$name" && $(id -Gn "$name") == "$name" ]] ||
        die "Compte de service inattendu."
      [[ ! -L "$dir" && ! -L "$state" ]] || die "Lien inattendu dans l’installation."
      install -d -o root -g "$name" -m 0750 "$dir"
      install -d -o "$name" -g "$name" -m 0700 "$state"
      for item in bearer tls.key tls.crt credential.json; do
        [[ "$item" != credential.json || "$forge" == gitlab ]] || continue
        path=$dir/$item
        if [[ -e "$path" || -L "$path" ]]; then
          if [[ ! -f "$path" || -L "$path" ]] || ! cmp -s "$stage/$forge/$item" "$path"; then
            die "Secret FORGE07 déjà installé avec un contenu différent."
          fi
        else
          install -o root -g "$name" -m 0440 "$stage/$forge/$item" "$path"
        fi
        [[ $(stat -c '%U:%G:%a' "$path") == "root:$name:440" ]] || die "Mode de secret inattendu."
      done
      unit=/etc/systemd/system/$name.service
      installed=$etc/.$name.unit-sha256
      sed "s/@FORGE@/$forge/g" "$stage/service.in" > "$stage/$name.service"
      if ! systemd-analyze verify "$stage/$name.service" > "$stage/$name.verify" 2>&1; then
        cat "$stage/$name.verify" >&2
        die "Unité systemd invalide."
      fi
      if [[ -e "$unit" || -L "$unit" ]]; then
        [[ -f "$unit" && ! -L "$unit" && $(stat -c '%u:%g:%a' "$unit") == 0:0:644 ]] || die "Unité inattendue."
        if ! cmp -s "$stage/$name.service" "$unit"; then
          [[ -f "$installed" && ! -L "$installed" && $(<"$installed") == "$(sha256sum "$unit" | cut -d' ' -f1)" ]] ||
            die "Le contenu de l’unité ne correspond pas à son reçu d’installation."
          next=$(mktemp /etc/systemd/system/.crewmunk-forge07.XXXXXXXX)
          install -m 0644 "$stage/$name.service" "$next"
          mv -fT "$next" "$unit"
        fi
      else
        install -m 0644 "$stage/$name.service" "$unit"
      fi
      sha256sum "$unit" | cut -d' ' -f1 > "$installed"
    done
    systemctl daemon-reload
    return
  fi

  if [[ "$action" == _manifest ]]; then
    case "$forge" in github|gitlab) ;; *) die "Forge inconnue." ;; esac
    dir=$etc/$forge
    python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$stage/manifest.json"
    next=$(mktemp "$dir/.manifest.XXXXXXXX")
    install -o root -g "crewmunk-forge07-$forge" -m 0640 "$stage/manifest.json" "$next"
    mv -fT "$next" "$dir/manifest.json"
    return
  fi

  [[ "$action" == _activate ]] || die "Action distante inconnue."
  for item in operations packages package.json; do
    if [[ -e "$app/$item" || -L "$app/$item" ]]; then
      [[ -L "$app/$item" && $(readlink "$app/$item") == "current/$item" ]] || die "Destination applicative occupée."
    else
      ln -s "current/$item" "$app/$item"
    fi
  done
  previous=
  if [[ -L "$app/current" ]]; then
    previous=$(readlink "$app/current")
    [[ "$previous" =~ ^releases/r-[A-Za-z0-9]+$ && -d "$app/$previous" ]] || die "Version active inconnue."
  elif [[ -e "$app/current" ]]; then
    die "Destination de la version active occupée."
  fi
  if [[ -z "$previous" ]] || ! diff -qr "$stage/release" "$app/$previous" >/dev/null; then
    release=$(mktemp -d "$app/releases/r-XXXXXXXX")
    cp -R "$stage/release/." "$release/"
    chown -R root:root "$release"
    chmod -R u=rwX,go=rX "$release"
    chmod 0755 "$release/operations/forge07/askpass.sh" "$release"
    next=$app/.current-${release##*/}
    ln -s "releases/${release##*/}" "$next"
    mv -fT "$next" "$app/current"
  fi
  for forge in "${forges[@]}"; do
    name=crewmunk-forge07-$forge; port=19471
    [[ "$forge" == github ]] || port=19472
    if ! systemctl is-active --quiet "$name" && [[ -n $(ss -H -lnt "sport = :$port") ]]; then
      die "Le port $port est occupé par un autre service."
    fi
    systemctl enable "$name.service"
    desired="$(readlink "$app/current") $(<"$etc/.$name.unit-sha256")"
    installed=$etc/.$name.running
    if systemctl is-active --quiet "$name" && [[ ! -f "$installed" || $(cat "$installed") != "$desired" ]]; then
      systemctl restart "$name.service"
    else
      systemctl start "$name.service"
    fi
    for _ in {1..40}; do
      [[ -n $(ss -H -lnt "sport = :$port") ]] && break
      sleep 0.25
    done
    if ! systemctl is-active --quiet "$name" ||
       [[ $(ss -H -lnt "sport = :$port" | awk '{print $4}') != "127.0.0.1:$port" ]]; then
      systemctl stop "$name"
      die "Écoute HTTPS de $name indisponible sur la boucle locale attendue."
    fi
    printf '%s\n' "$desired" > "$installed"
  done
}

case "$action" in
  _prepare|_activate|_manifest) [[ $(id -u) == 0 ]] || die "Privilèges du provisionneur requis."; remote_install "$2" "${3:-}"; exit ;;
  prepare|activate|manifest|tunnel) ;;
  *) die "Actions admises : prepare, tunnel, activate, manifest FORGE CHEMIN." ;;
esac
private="$HOME/Library/Application Support/Crewmunk/forge07-exercice"
[[ ! -L "$private" ]] || die "Le dossier de recette est un lien."
mkdir -p "$private"
python3 -c 'import os,stat,sys; s=os.stat(sys.argv[1]); sys.exit(s.st_uid!=os.getuid() or stat.S_IMODE(s.st_mode)!=0o700)' "$private" ||
  die "Le dossier de recette doit appartenir au compte local avec mode 0700."
host=${CREWMUNK_FORGE07_SSH_HOST:-}
if [[ -n ${CREWMUNK_FORGE07_SSH_CONFIG:-} ]]; then
  [[ -z "$host" ]] || die "Fournir une seule source d’alias SSH."
  host=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sshHost"])' "$CREWMUNK_FORGE07_SSH_CONFIG")
fi
host_file=$private/ssh-host
if [[ -e "$host_file" || -L "$host_file" ]]; then
  python3 -c 'import os,stat,sys; s=os.lstat(sys.argv[1]); sys.exit(not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or stat.S_IMODE(s.st_mode)!=0o600)' "$host_file" ||
    die "La configuration SSH FORGE07 doit être privée."
  [[ -z "$host" || "$host" == "$(<"$host_file")" ]] || die "Hôte différent de l’installation existante."
  host=$(<"$host_file")
fi
[[ "$host" =~ ^[a-zA-Z0-9][a-zA-Z0-9._@-]*$ ]] || die "Configurer l’alias SSH du pilote dans prepare."
if [[ ! -e "$host_file" ]]; then
  [[ "$action" == prepare ]] || die "Préparer la configuration SSH FORGE07."
  saved=$(mktemp "$private/.ssh-host.XXXXXXXX")
  printf '%s\n' "$host" > "$saved"
  ln "$saved" "$host_file"
  rm "$saved"
fi
ssh_args=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ConnectTimeout=10)
if [[ "$action" == tunnel ]]; then
  socket=$private/tunnel.sock
  if ssh "${ssh_args[@]}" -S "$socket" -O check "$host" >/dev/null 2>&1; then exit 0; fi
  exec ssh "${ssh_args[@]}" -S "$socket" -M -o ControlPersist=yes -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -fNT \
    -L 127.0.0.1:19471:127.0.0.1:19471 -L 127.0.0.1:19472:127.0.0.1:19472 "$host"
fi
if [[ -S "$private/tunnel.sock" ]] && ssh "${ssh_args[@]}" -S "$private/tunnel.sock" -O check "$host" >/dev/null 2>&1; then
  ssh_args+=(-S "$private/tunnel.sock")
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d "$private/.stage.XXXXXXXX")
remote_stage=
cleanup() {
  if [[ "$remote_stage" =~ ^/tmp/crewmunk-forge07\.[A-Za-z0-9]+$ ]]; then
    ssh "${ssh_args[@]}" "$host" rm -r -- "$remote_stage" </dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
stage=$scratch/upload
mkdir "$stage"
cp "$script_dir/provision.sh" "$stage/"
forge=
if [[ "$action" == prepare ]]; then
  # The shell keeps the same open file description, and hence the lock, until it exits.
  exec 9>>"$private/provision.lock"
  python3 -c 'import fcntl; fcntl.flock(9,fcntl.LOCK_EX)'
  ca=$private/guard-ca.pem
  ca_key=$private/guard-ca.key
  if [[ ! -e "$ca" && ! -e "$ca_key" ]]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$scratch/ca.key" -out "$scratch/ca.pem" -days 1825 \
      -subj '/CN=Crewmunk FORGE07 private CA' \
      -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
      -addext 'subjectKeyIdentifier=hash'
    ln "$scratch/ca.key" "$ca_key"; ln "$scratch/ca.pem" "$ca"
  fi
  [[ -f "$ca" && ! -L "$ca" && -f "$ca_key" && ! -L "$ca_key" ]] || die "Paire CA incomplète."
  cmp -s <(openssl x509 -in "$ca" -pubkey -noout) <(openssl pkey -in "$ca_key" -pubout) || die "Paire CA incohérente."
  cp "$script_dir/service.in" "$stage/"
  for forge in "${forges[@]}"; do
    key=$private/$forge.tls.key; cert=$private/$forge.tls.crt; bearer=$private/$forge.bearer
    if [[ ! -e "$key" && ! -e "$cert" ]]; then
      openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$scratch/$forge.key" -out "$scratch/$forge.csr" -subj "/CN=crewmunk-forge07-$forge"
      printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
        'subjectKeyIdentifier=hash' 'authorityKeyIdentifier=keyid:always' \
        'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:localhost,IP:127.0.0.1' > "$scratch/leaf.ext"
      openssl x509 -req -in "$scratch/$forge.csr" -CA "$ca" -CAkey "$ca_key" \
        -set_serial "0x$(openssl rand -hex 16)" -days 365 -extfile "$scratch/leaf.ext" -out "$scratch/$forge.crt"
      ln "$scratch/$forge.key" "$key"; ln "$scratch/$forge.crt" "$cert"
    fi
    [[ -f "$cert" && ! -L "$cert" && -f "$key" && ! -L "$key" ]] || die "Paire TLS incomplète."
    cmp -s <(openssl x509 -in "$cert" -pubkey -noout) <(openssl pkey -in "$key" -pubout) || die "Paire TLS incohérente."
    openssl verify -x509_strict -purpose sslserver -verify_hostname localhost -CAfile "$ca" "$cert" >/dev/null
    openssl verify -x509_strict -purpose sslserver -verify_ip 127.0.0.1 -CAfile "$ca" "$cert" >/dev/null
    if [[ ! -e "$bearer" ]]; then openssl rand -hex 32 > "$scratch/$forge.bearer"; ln "$scratch/$forge.bearer" "$bearer"; fi
    [[ -f "$bearer" && ! -L "$bearer" ]] || die "Bearer absent."
    python3 -c 'import re,sys; sys.exit(re.fullmatch(rb"[a-f0-9]{64}\n",open(sys.argv[1],"rb").read()) is None)' "$bearer" || die "Bearer invalide."
    chmod 0600 "$ca" "$ca_key" "$cert" "$key" "$bearer"
    mkdir "$stage/$forge"
    cp "$key" "$stage/$forge/tls.key"; cp "$cert" "$stage/$forge/tls.crt"; cp "$bearer" "$stage/$forge/bearer"
  done
  cmp -s "$private/github.bearer" "$private/gitlab.bearer" && die "Les deux origines doivent avoir des bearers distincts."
  cmp -s "$private/github.tls.key" "$private/gitlab.tls.key" && die "Les deux origines doivent avoir des clés TLS distinctes."
  credential=$private/gitlab-deploy-read-repository.json
  python3 -c 'import json,os,stat,sys; f=sys.argv[1]; s=os.lstat(f); assert stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode)==0o600 and s.st_uid==os.getuid(); c=json.load(open(f)); assert set(c)=={"username","token"} and all(isinstance(v,str) and v for v in c.values())' "$credential"
  cp "$credential" "$stage/gitlab/credential.json"
  cat > "$scratch/install-manifest" <<'HOOK'
#!/bin/sh
# Crewmunk FORGE07 - manifest installer
set -eu
[ "$#" -eq 2 ] || exit 64
exec /bin/bash "$(dirname "$0")/provision.sh" manifest "$1" "$2"
HOOK
  for item in provision.sh install-manifest; do
    path=$private/$item
    if [[ -e "$path" || -L "$path" ]]; then
      [[ -f "$path" && ! -L "$path" && $(sed -n '2p' "$path") == '# Crewmunk FORGE07 - '* ]] ||
        die "Un autre fichier occupe le nom du programme privé."
    fi
    if [[ "$item" == provision.sh ]]; then cp "$script_dir/provision.sh" "$scratch/$item"; fi
    chmod 0700 "$scratch/$item"
    mv -f "$scratch/$item" "$path"
  done
elif [[ "$action" == activate ]]; then
  dest=$stage/release; modules=$dest/operations/forge07; dist=$dest/packages/git-integration/dist
  mkdir -p "$modules/dist" "$dist"
  cp "$script_dir/guard.mjs" "$script_dir/repository.mjs" "$script_dir/askpass.sh" "$modules/"
  chmod 0755 "$modules/askpass.sh"
  cp "$script_dir/dist/contract.mjs" "$modules/dist/"
  cp "$script_dir/../../packages/git-integration/dist/"{r0-documentation,git-objects}.js "$dist/"
  printf '%s\n' '{"type":"module"}' > "$dest/package.json"
else
  forge=${2:-}
  case "$forge" in github|gitlab) ;; *) die "Forge inconnue." ;; esac
  [[ $# == 3 && -f $3 && ! -L $3 ]] || die "Manifeste local requis."
  python3 -c 'import os,stat,sys; s=os.stat(sys.argv[1]); sys.exit(s.st_uid!=os.getuid() or stat.S_IMODE(s.st_mode)!=0o600)' "$3" ||
    die "Le manifeste doit appartenir au compte local avec mode 0600."
  cp -- "$3" "$stage/manifest.json"
fi
remote_stage=$(ssh "${ssh_args[@]}" "$host" 'umask 077; mktemp -d /tmp/crewmunk-forge07.XXXXXXXX')
[[ "$remote_stage" =~ ^/tmp/crewmunk-forge07\.[A-Za-z0-9]+$ ]] || die "Répertoire distant imprévu."
COPYFILE_DISABLE=1 tar --no-xattrs -C "$stage" -cf - . |
  ssh "${ssh_args[@]}" "$host" tar --no-same-owner --no-same-permissions -xf - -C "$remote_stage"
ssh "${ssh_args[@]}" "$host" sudo -n bash "$remote_stage/provision.sh" "_$action" "$remote_stage" "${forge:-none}"
if [[ "$action" == activate ]]; then
  python3 - "$private" <<'PY'
import http.client
import json
import pathlib
import ssl
import sys

directory = pathlib.Path(sys.argv[1])
context = ssl.create_default_context(cafile=str(directory / "guard-ca.pem"))
context.verify_flags |= ssl.VERIFY_X509_STRICT
for forge, port in (("github", 19471), ("gitlab", 19472)):
    client = http.client.HTTPSConnection("127.0.0.1", port, context=context, timeout=5)
    try:
        client.connect()
        leaf = ssl.PEM_cert_to_DER_cert((directory / (forge + ".tls.crt")).read_text())
        if client.sock.getpeercert(binary_form=True) != leaf:
            sys.exit("Certificat d’une autre origine.")
        client.request("GET", "/readyz")
        response = client.getresponse()
        if response.status != 200 or json.load(response).get("status") != "ready":
            sys.exit("Gardien indisponible sur le tunnel privé.")
        print(f"{forge} HTTPS 200")
    finally:
        client.close()
PY
fi
