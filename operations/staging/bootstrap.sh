#!/usr/bin/env bash
# CrewMunk E9 staging host bootstrap (Ubuntu 26.04 Docker host), 10_DEPLOYMENT_UPDATES.md
# "Bootstrap et installation du VPS". Read the plan first, then apply it as root:
#   bash operations/staging/bootstrap.sh --dry-run --package DIR --key FILE --commit SHA
#   sudo bash operations/staging/bootstrap.sh --package DIR --key FILE --commit SHA
# --dry-run only reads; --root DIR (dry-run only) reads a fake root instead of /.
# Access model (DECISIONS.md D10): public HTTPS behind the Cloudflare proxy, SSH by key only, and
# the application's mandatory TOTP for every member. ufw allows SSH from the access route and
# 443/tcp from Cloudflare's edge ranges only, the list kept in infra/Caddyfile.desktop (read here,
# never fetched), and refuses any other public rule; sshd must refuse passwords and keyboard-
# interactive logins. The API listens on 127.0.0.1 only (apps/api/src/main.ts).
# Owner decisions come from the environment; a real run refuses while one is open:
#   CREWMUNK_ACCESS_ROUTE, the SSH source: "any" or an IPv4 CIDR; ufw allows SSH from it only.
#   CREWMUNK_TLS_MODE ("auto" or "dns01-cloudflare", as web.env sets it for Caddy). Behind the
#     Cloudflare proxy with 443 only, certificates come over DNS-01: "auto" would need port 80.
# TLS mode "dns01-cloudflare" needs web.env to select it for Caddy (infra/Caddyfile.desktop) with
# the zone-scoped DNS token, and /usr/bin/caddy to be the pinned build with
# dns.providers.cloudflare (implementation/E9_STAGING_RUNBOOK.md, H6). The token is never read or
# printed here.
# The operator provides, outside the repository and never printed here:
#   /etc/crewmunk/{api,postgres,web,backup}.env (mode 0600), /etc/crewmunk/Caddyfile from
#   infra/Caddyfile.desktop for the TLS mode, and /usr/bin/caddy.
# The daily off-host backup (crewmunk-backup.timer, infra/backup-r2.mjs) reads the R2 bucket and
# its token from backup.env and seals each archive to /etc/crewmunk/backup-recipient.pem, the
# owner's RSA public key. The private key stays with the owner, off this host; a private key in
# that file stops the run.
# The signed package (infra/README.md) must be owned by the service user, whose pnpm 10.33.0
# store is already filled, and this checkout must be readable by that user (not under a 0750
# home): infra/install-host-release.mjs runs as that user to verify and install it offline.
# Every step is checked first and kept when already in place. Anything that differs from what
# this script would create (release, database image, units, Docker config) stops the run.
set -euo pipefail
umask 077
die() { echo "bootstrap: $*" >&2; exit 1; }

dry=0 root=/ package='' key='' commit=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run) dry=1 ;;
    --root) root=${2:?--root needs a directory}; shift ;;
    --package) package=${2:?--package needs a directory}; shift ;;
    --key) key=${2:?--key needs a file}; shift ;;
    --commit) commit=${2:?--commit needs a SHA}; shift ;;
    *) die "unknown argument $1" ;;
  esac
  shift
done
[[ $dry == 1 || $root == / ]] || die "--root is only allowed with --dry-run"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "--commit must be the 40-hex Git SHA of the target release"
[[ -n $package && -n $key ]] || die "--package and --key are required"
[[ $dry == 1 || $(id -u) == 0 ]] || die "a real run needs root"
if [[ $dry == 0 ]]; then
  exec 9>/run/lock/crewmunk-bootstrap.lock
  flock -x 9
fi
R=${root%/}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$(dirname "$here")")
installer=$repo/infra/install-host-release.mjs
svc=${CREWMUNK_SERVICE_USER:-crewmunk}
[[ $svc =~ ^[a-z_][a-z0-9_-]*$ ]] || die "invalid service user name"
access=${CREWMUNK_ACCESS_ROUTE:-'<OWNER: SSH source, "any" or an IPv4 CIDR>'}
tls=${CREWMUNK_TLS_MODE:-'<OWNER: TLS mode>'}
ssh_port=${CREWMUNK_SSH_PORT:-22}
[[ $ssh_port =~ ^[0-9]{1,5}$ ]] || die "invalid CREWMUNK_SSH_PORT"
# 10_DEPLOYMENT_UPDATES.md:68 asks to check resources and disk space but sets no value.
# shortcut: both floors are unsourced guesses, <OWNER/TECH LEAD: host floors> replaces them.
min_mem_kib=$((4 * 1024 * 1024))
min_free_gib=${CREWMUNK_MIN_FREE_GIB:-20}
# Same digest as infra/install-host-release.mjs; platform coverage of this digest is unverified.
pg_image=docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c
etc=/etc/crewmunk app=/opt/crewmunk state=/var/lib/crewmunk lib=/usr/local/lib/crewmunk
rules=$R/etc/ufw/user.rules rules6=$R/etc/ufw/user6.rules
caddy_source=$repo/infra/Caddyfile.desktop
# shellcheck disable=SC2207 # one CIDR per line, no spaces (bash 3.2 has no mapfile)
cloudflare=($(sed -n 's/^[[:space:]]*not remote_ip \([0-9a-f.:/]*\)$/\1/p' "$caddy_source"))
[[ ${#cloudflare[@]} -gt 0 ]] || die "infra/Caddyfile.desktop lists no Cloudflare range"
# Caddy v2.11.9 with caddy-dns/cloudflare, built as implementation/E9_STAGING_RUNBOOK.md H6
# describes. A pin is recorded only once two independent builds give the same digest.
case $(uname -m) in
  x86_64) caddy_sha256='<TECH LEAD: sha256 of the reproducible linux/amd64 Caddy DNS-01 build>' ;;
  *) caddy_sha256='<TECH LEAD: sha256 of the reproducible linux/arm64 Caddy DNS-01 build>' ;;
esac
# Dry-run only, for the LOCAL/SYNTHETIC tests; a real run always checks the committed pin.
[[ $dry == 0 ]] || caddy_sha256=${CREWMUNK_DRY_RUN_CADDY_SHA256:-$caddy_sha256}
case $tls in
  *'<OWNER:'* | auto | dns01-cloudflare) ;;
  *) die "CREWMUNK_TLS_MODE must be \"auto\" or \"dns01-cloudflare\", not $tls" ;;
esac
# Caddy takes its mode from web.env (default auto), so the DNS-01 checks follow web.env too.
web_tls=auto
if [[ -f $R$etc/web.env ]]; then
  [[ -r $R$etc/web.env ]] || die "$etc/web.env is not readable; run as root"
  lines=$(grep -E '^[^#;]*CREWMUNK_TLS_MODE' "$R$etc/web.env" | sort -u || true)
  case $lines in
    '') ;;
    CREWMUNK_TLS_MODE=auto | CREWMUNK_TLS_MODE=dns01-cloudflare) web_tls=${lines#*=} ;;
    *) die "$etc/web.env must set CREWMUNK_TLS_MODE once, to auto or dns01-cloudflare" ;;
  esac
  [[ $tls == *'<OWNER:'* || $tls == "$web_tls" ]] ||
    die "CREWMUNK_TLS_MODE=$tls differs from $etc/web.env ($web_tls), which Caddy uses"
fi
dns01=0
[[ $tls != dns01-cloudflare && $web_tls != dns01-cloudflare ]] || dns01=1

planned=0 open=0
ok() { printf 'ok    %s\n' "$*"; }
todo() { printf 'todo  %s\n' "$*"; open=$((open + 1)); }
# act STEP DESCRIPTION COMMAND...: print the change, run it only outside dry-run.
act() {
  local step=$1 description=$2
  shift 2
  printf 'plan  %s: %s\n' "$step" "$description"
  planned=$((planned + 1))
  [[ $dry == 1 ]] || "$@"
}
perm() { stat -c '%U:%a' "$1" 2>/dev/null || stat -f '%Su:%Lp' "$1"; }
apt_install() { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$1"; }
installer_run() { runuser -u "$svc" -- /usr/bin/node "$installer" "$package" "$key" "$commit" "$app/release" --staging "$@"; }
ufw_enabled() { grep -qx 'ENABLED=yes' "$R/etc/ufw/ufw.conf" 2>/dev/null; }

echo "CrewMunk staging bootstrap, target release $commit ($([[ $dry == 1 ]] && echo dry-run || echo apply))"

# 1. Read-only preflight. Nothing changes before every check below has passed.
for decision in "SSH source=$access" "TLS mode=$tls"; do
  case $decision in *'<OWNER:'*) todo "owner: $decision" ;; *) ok "owner: $decision" ;; esac
done
[[ -f $R/etc/os-release ]] || die "/etc/os-release is missing"
osval() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$R/etc/os-release"; }
[[ "$(osval ID) $(osval VERSION_ID)" == "ubuntu 26.04" ]] || die "Ubuntu 26.04 is required, found $(osval ID) $(osval VERSION_ID)"
ok "os: Ubuntu 26.04"
case $(uname -m) in x86_64 | aarch64 | arm64) ok "arch: $(uname -m)" ;; *) die "unsupported architecture $(uname -m)" ;; esac
mem=$(awk '/^MemTotal:/ { print $2 }' "$R/proc/meminfo")
[[ ${mem:-0} -ge $min_mem_kib ]] || die "at least 4 GiB of memory is required, found ${mem:-0} KiB"
free_kib=$(df -Pk "$R/" | awk 'NR == 2 { print $4 }')
[[ $free_kib -ge $((min_free_gib * 1024 * 1024)) ]] || die "at least $min_free_gib GiB free is required"
ok "resources: memory and free disk above the floors"

need_env() {
  local file=$etc/$1 name
  shift
  if [[ ! -f $R$file ]]; then
    todo "operator: create $file (mode 0600, directory $etc mode 0755) with $*"
    return
  fi
  [[ $(perm "$R$file") == *:600 ]] || die "$file must have mode 0600"
  for name; do grep -q "^$name=." "$R$file" || die "$file lacks $name"; done
  ok "secrets: $file has $*"
}
need_env api.env CREWMUNK_DATABASE_URL CREWMUNK_AUTH_SECRET CREWMUNK_API_ORIGIN CREWMUNK_WEB_ORIGIN
need_env postgres.env POSTGRES_PASSWORD
if [[ $dns01 == 1 ]]; then
  need_env web.env CREWMUNK_VPS_HOST CREWMUNK_TLS_MODE CREWMUNK_CLOUDFLARE_DNS_TOKEN
else
  need_env web.env CREWMUNK_VPS_HOST
fi
need_env backup.env CREWMUNK_R2_ENDPOINT CREWMUNK_R2_BUCKET CREWMUNK_R2_ACCESS_KEY_ID CREWMUNK_R2_SECRET_ACCESS_KEY
recipient=$etc/backup-recipient.pem
if [[ ! -f $R$recipient ]]; then
  todo "owner: provide $recipient, the public half of the backup key (RSA, 3072 bits or more); the private half stays off this host"
elif grep -q 'PRIVATE KEY' "$R$recipient"; then
  die "$recipient holds a private key; only the owner's public key goes on this host"
elif ! grep -qx -- '-----BEGIN PUBLIC KEY-----' "$R$recipient"; then
  die "$recipient is not a PEM public key"
elif [[ -L $R$recipient || $(perm "$R$recipient") != "$(id -un):644" ]]; then
  die "$recipient must be owned by $(id -un) with mode 0644"
else
  ok "backup: $recipient is a public key"
fi
caddy_run=1
if [[ ! -x $R/usr/bin/caddy ]]; then
  todo "operator: install Caddy for TLS mode ($tls) at /usr/bin/caddy"
elif [[ $dns01 == 0 ]]; then
  ok "caddy: /usr/bin/caddy"
else
  # Checked before Caddy runs at all: neither a real run nor a dry-run executes an unpinned binary.
  if [[ $caddy_sha256 == *'<TECH LEAD:'* ]]; then
    todo "tech lead: pin $caddy_sha256 in bootstrap.sh"
    [[ $dry == 1 ]] || die "no pinned Caddy DNS-01 build for $(uname -m)"
    todo "caddy: the module, listen and DNS-01 checks wait for the pin; /usr/bin/caddy is not run unpinned"
    caddy_run=0
  else
    sha=$(sha256sum "$R/usr/bin/caddy" 2>/dev/null || shasum -a 256 "$R/usr/bin/caddy")
    [[ ${sha%% *} == "$caddy_sha256" ]] || die "/usr/bin/caddy has sha256 ${sha%% *}, not the pinned DNS-01 build $caddy_sha256"
    ok "caddy: /usr/bin/caddy is the pinned DNS-01 build"
    "$R/usr/bin/caddy" list-modules 2>/dev/null | grep -qx dns.providers.cloudflare ||
      die "/usr/bin/caddy lacks dns.providers.cloudflare"
    ok "caddy: dns.providers.cloudflare"
  fi
fi
# Caddy drops Cf-Connecting-Ip from peers outside the same ranges ufw opens 443 to.
if [[ ! -f $R$etc/Caddyfile ]]; then
  todo "operator: copy infra/Caddyfile.desktop to $etc/Caddyfile"
elif cmp -s "$caddy_source" "$R$etc/Caddyfile"; then
  ok "caddy: $etc/Caddyfile is infra/Caddyfile.desktop"
else
  die "$etc/Caddyfile differs from infra/Caddyfile.desktop; copy it again (TLS mode and host come from web.env)"
fi
if [[ $dns01 == 1 && $caddy_run == 1 && -x $R/usr/bin/caddy && -f $R$etc/Caddyfile && -f $R$etc/web.env ]]; then
  vars=()
  # The DNS token stays out of adapt: Caddy reads it at run time through {env.*}.
  while IFS= read -r entry; do
    [[ $entry =~ ^[A-Za-z_][A-Za-z0-9_]*= && $entry != CREWMUNK_CLOUDFLARE_DNS_TOKEN=* ]] && vars+=("$entry")
  done <"$R$etc/web.env"
  # The values travel in the environment, not argv, which ps and /proc/<pid>/cmdline show to any
  # local user. Like env -i, adapt inherits nothing else; positional paths survive any web.env name.
  adapted=$(
    set -- "$R/usr/bin/caddy" "$R$etc/Caddyfile" "$app/release/apps/web/dist"
    for name in $(compgen -e); do export -n "$name"; done 2>/dev/null
    for entry in ${vars[@]+"${vars[@]}"}; do export "$entry"; done
    export CREWMUNK_WEB_DIST="$3"
    exec "$1" adapt --config "$2" --adapter caddyfile 2>/dev/null
  ) || die "caddy adapt rejects $etc/Caddyfile"
  { grep -qF '"name":"cloudflare"' <<<"$adapted" && grep -qF '{env.CREWMUNK_CLOUDFLARE_DNS_TOKEN}' <<<"$adapted" &&
    grep -qF '"ca":"https://acme-v02.api.letsencrypt.org/directory"' <<<"$adapted"; } ||
    die "$etc/Caddyfile does not request Let's Encrypt over DNS-01 with {env.CREWMUNK_CLOUDFLARE_DNS_TOKEN}; set CREWMUNK_TLS_MODE=dns01-cloudflare in $etc/web.env"
  ok "caddy: Let's Encrypt over Cloudflare DNS-01"
fi
# SSH by key only. sshd keeps the first value it reads, and Ubuntu's sshd_config includes
# sshd_config.d/*.conf first. shortcut: reads the files, not sshd -T; a Match block stops the run
# instead of being followed.
sshd_files=("$R"/etc/ssh/sshd_config.d/*.conf "$R/etc/ssh/sshd_config")
! grep -qiE '^[[:space:]]*Match[[:space:]]' "${sshd_files[@]}" 2>/dev/null ||
  die "the sshd configuration has a Match block, which this check cannot follow; review it by hand"
first() {
  cat "${sshd_files[@]}" 2>/dev/null | awk -v key="$1" 'tolower($1) == key { print tolower($2); exit }' || true
}
if [[ $(first passwordauthentication) == no && $(first kbdinteractiveauthentication) == no ]]; then
  ok "ssh: password and keyboard-interactive authentication are off"
else
  todo "operator: set PasswordAuthentication no and KbdInteractiveAuthentication no in /etc/ssh/sshd_config.d (SSH by key only), then reload sshd"
fi
# shortcut: IPv4 only; an IPv4 source leaves IPv6 SSH denied. Add an IPv6 CIDR if the route needs it.
cidr_ok() {
  local a b c d n
  IFS=./ read -r a b c d n <<<"$1"
  [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ && $a -le 255 && $b -le 255 && $c -le 255 && $d -le 255 && $n -ge 1 && $n -le 32 ]]
}
case $access in
  *'<OWNER:'*) ssh_from=$access ;;
  any) ssh_from=0.0.0.0/0 ;;
  *)
    cidr_ok "$access" || die "CREWMUNK_ACCESS_ROUTE must be \"any\" or an IPv4 CIDR (prefix 1-32)"
    ssh_from=$access
    ;;
esac
# The only public ufw rules: SSH from the access route, 443/tcp from Cloudflare's ranges. Any other
# rule (another port, UDP, 443 from anywhere, an interface-scoped rule) stops the run; this script
# never deletes rules.
allowed=()
if [[ $access == *'<OWNER:'* ]]; then
  ssh_rule="(allow|limit) tcp $ssh_port (0\.0\.0\.0/0 any [0-9./]+|::/0 any [0-9a-f:/]+) in"
elif [[ $access == any ]]; then
  ssh_rule="(allow|limit) tcp $ssh_port (0\.0\.0\.0/0 any 0\.0\.0\.0/0|::/0 any ::/0) in"
else
  ssh_rule="(allow|limit) tcp $ssh_port 0\.0\.0\.0/0 any ${access//./\\.} in"
fi
for range in "${cloudflare[@]}"; do
  if [[ $range == *:* ]]; then allowed+=("allow tcp 443 ::/0 any $range in"); else allowed+=("allow tcp 443 0.0.0.0/0 any $range in"); fi
done
while IFS= read -r rule; do
  rule=${rule#\#\#\# tuple \#\#\# }
  [[ $rule =~ ^$ssh_rule$ ]] && continue
  for want in "${allowed[@]}"; do [[ $rule == "$want" ]] && continue 2; done
  die "ufw rule \"$rule\" is outside the D10 access model (SSH from the access route, 443/tcp from Cloudflare); delete it by hand"
done < <(grep -shE '^### tuple ### (allow|limit) ' "$rules" "$rules6" || true)

if line=$(grep "^$svc:" "$R/etc/passwd"); then
  [[ $(cut -d: -f6,7 <<<"$line") == "$state:/usr/sbin/nologin" ]] || die "account $svc exists with another home or shell"
fi
case ",$(grep '^docker:' "$R/etc/group" 2>/dev/null | cut -d: -f4)," in
  *",$svc,"*) die "$svc is in the docker group, which is root-equivalent" ;;
esac

# The installed release must be the target: never keep or replace another one silently.
release=installed
if [[ -e $R$app/release || -L $R$app/release ]]; then
  marker=$R$app/release/.crewmunk-host-install.json
  [[ -f $marker && ! -L $marker ]] || die "$app/release exists without its installation marker; inspect it by hand"
  installed=$(sed -n 's/^{"commit":"\([0-9a-f]\{40\}\)".*/\1/p' "$marker")
  [[ -n $installed ]] || die "$app/release has an unreadable installation marker"
  [[ $installed == "$commit" ]] ||
    die "installed release $installed differs from target $commit; this bootstrap installs a first release only, use the signed update sequence (10_DEPLOYMENT_UPDATES.md)"
else
  release=absent
  [[ -d $package && -f $key ]] || die "the signed package directory and its public key must exist"
fi

if [[ -x $R/usr/bin/docker ]]; then
  pg=$("$R/usr/bin/docker" inspect --format '{{.Config.Image}} {{.State.Running}}' crewmunk-postgres 2>/dev/null) || pg=
  case $pg in
    '' | "$pg_image true" | "$pg_image false") ;;
    *) die "crewmunk-postgres runs ${pg% *}, not $pg_image; this bootstrap never replaces a database container" ;;
  esac
  # Docker-published ports bypass ufw. Every container counts, stopped ones publish when they
  # start, and only an explicit loopback host address passes (an empty one follows the daemon
  # default, which may not be loopback yet).
  ids=$("$R/usr/bin/docker" ps -aq) || die "docker ps failed"
  if [[ -n $ids ]]; then
    # shellcheck disable=SC2016,SC2086 # a Go template, and one argument per container id
    published=$("$R/usr/bin/docker" inspect --format '{{.Name}}{{range $port, $binds := .HostConfig.PortBindings}}{{range $binds}} {{.HostIp}}:{{.HostPort}}->{{$port}}{{end}}{{end}}' $ids) ||
      die "docker inspect failed"
    exposed=$(grep -vE '^[^ ]+( (127\.0\.0\.1|::1):[^ ]+)*$' <<<"$published" || true)
    [[ -z $exposed ]] || die "a container publishes a port beyond loopback, which bypasses ufw: $exposed"
  fi
  ok "docker: no container port is published beyond loopback"
else
  pg=
fi

# node_ok VERSION: Node >=24.22.1 <25 (package.json), from "v24.22.1" or apt's "1:24.22.1+dfsg-1".
node_ok() {
  local version=${1#v} major minor patch
  IFS=. read -r major minor patch <<<"${version#*:}"
  [[ $major == 24 && $minor =~ ^[0-9]+$ ]] || return 1
  patch=${patch%%[!0-9]*}
  [[ $minor -gt 22 || ($minor == 22 && ${patch:-0} -ge 1) ]]
}
need_node='Node >=24.22.1 <25 is required (package.json)'
if [[ -x $R/usr/bin/node ]]; then
  version=$("$R/usr/bin/node" --version)
  node_ok "$version" || die "Node $version is installed, $need_node; this bootstrap does not replace it"
else
  # shortcut: reads the current apt lists; the check after the install catches a newer candidate.
  version=$("$R/usr/bin/apt-cache" policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: //p') || version=
  node_ok "$version" || die "apt offers nodejs ${version:-(none)}, $need_node; install Node 24 by hand first"
fi

[[ $dry == 1 || $open == 0 ]] || die "$open owner or operator item(s) are open; run --dry-run to list them"

# 2. Changes, each kept when already in place.
if [[ -n ${line:-} ]]; then
  ok "user: $svc"
else
  act user "useradd --system --user-group --home-dir $state --shell /usr/sbin/nologin $svc" \
    useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin "$svc"
fi
for dir in "$state" "$state/workflow" "$state/caddy" "$app"; do
  if [[ -d $R$dir && ! -L $R$dir && $(perm "$R$dir") == "$svc:700" ]]; then
    ok "dir: $dir"
  else
    act dir "install -d -o $svc -g $svc -m 0700 $dir" install -d -o "$svc" -g "$svc" -m 0700 "$dir"
  fi
done

install_package() {
  if [[ -x $R$2 ]]; then ok "$1: $2"; else act "$1" "apt-get install $3" apt_install "$3"; fi
}
install_package docker /usr/bin/docker docker.io
install_package ufw /usr/sbin/ufw ufw
install_package node /usr/bin/node nodejs
[[ $dry == 1 ]] || node_ok "$(/usr/bin/node --version)" || die "apt installed Node $(/usr/bin/node --version), $need_node"

# Docker publishes ports through its own iptables chains, ahead of ufw. Defaulting published
# ports to loopback closes that bypass; the audit at the end refuses any public publication.
daemon=$R/etc/docker/daemon.json
docker_loopback() {
  install -d -m 0755 /etc/docker
  printf '%s\n' '{ "ip": "127.0.0.1" }' >/etc/docker/daemon.json
  chmod 0644 /etc/docker/daemon.json
  systemctl restart docker
}
if [[ -f $daemon ]] && grep -Eq '"ip"[[:space:]]*:[[:space:]]*"127\.0\.0\.1"' "$daemon"; then
  ok "docker: published ports default to 127.0.0.1"
elif [[ -e $daemon ]]; then
  die "/etc/docker/daemon.json lacks \"ip\": \"127.0.0.1\"; merge it by hand, Docker-published ports bypass ufw"
else
  act docker 'write /etc/docker/daemon.json {"ip": "127.0.0.1"} and restart Docker, which interrupts running containers' docker_loopback
fi

# allow PORT/PROTO [SOURCE], the source defaulting to anywhere; an IPv6 source is in user6.rules.
allow() {
  local from=${2:-0.0.0.0/0} file=$rules any=0.0.0.0/0
  [[ $from != *:* ]] || file=$rules6 any=::/0
  if [[ -f $file ]] && grep -qxF "### tuple ### allow ${1#*/} ${1%/*} $any any $from in" "$file"; then
    ok "firewall: allow $1 from $from"
  elif [[ $from == 0.0.0.0/0 ]]; then
    act firewall "ufw allow $1" ufw allow "$1"
  else
    act firewall "ufw allow from $from to any port ${1%/*} proto ${1#*/}" \
      ufw allow from "$from" to any port "${1%/*}" proto "${1#*/}"
  fi
}
ufw_enable() {
  [[ -n $(ss -H -ltn "sport = :$ssh_port") ]] || die "nothing listens on $ssh_port/tcp; refusing to enable ufw"
  ufw --force enable
}
if grep -qx 'DEFAULT_INPUT_POLICY="DROP"' "$R/etc/default/ufw" 2>/dev/null; then
  ok "firewall: default deny incoming"
else
  act firewall "ufw default deny incoming" ufw default deny incoming
fi
allow "$ssh_port/tcp" "$ssh_from"
for range in "${cloudflare[@]}"; do allow 443/tcp "$range"; done
if ufw_enabled; then
  ok "firewall: enabled"
else
  act firewall "ufw --force enable (after checking that sshd listens on $ssh_port/tcp; new SSH sessions then come only from $ssh_from)" ufw_enable
fi

case $pg in
  "$pg_image true") ok "postgres: crewmunk-postgres runs $pg_image" ;;
  "$pg_image false") act postgres "docker start crewmunk-postgres" docker start crewmunk-postgres ;;
  *)
    act postgres "docker run -d --name crewmunk-postgres --restart unless-stopped -p 127.0.0.1:5432:5432 -v crewmunk-pgdata:/var/lib/postgresql --env-file $etc/postgres.env $pg_image" \
      docker run -d --name crewmunk-postgres --restart unless-stopped -p 127.0.0.1:5432:5432 \
      -v crewmunk-pgdata:/var/lib/postgresql --env-file "$etc/postgres.env" "$pg_image"
    ;;
esac

if [[ $release == installed ]]; then
  ok "release: $commit installed"
  [[ $dry == 1 ]] || installer_run --verify-only
else
  act release "install signed release $commit to $app/release as $svc" installer_run
fi

# The backup runs as root from root-owned copies, never from this operator-writable checkout.
for file in infra/backup-r2.mjs quality/e8/archive-crypto.mjs; do
  if [[ -e $R$lib/$file || -L $R$lib/$file ]]; then
    { [[ -f $R$lib/$file && ! -L $R$lib/$file ]] && cmp -s "$repo/$file" "$R$lib/$file"; } ||
      die "$lib/$file differs from $file; reconcile it by hand"
    [[ $(perm "$R$lib/$file") == "$(id -un):644" ]] || die "$lib/$file must be owned by $(id -un) with mode 0644"
    ok "backup: $lib/$file"
  else
    act backup "install -D -m 0644 $file $lib/$file" install -D -m 0644 "$repo/$file" "$lib/$file"
  fi
done

write_unit() {
  local tmp
  tmp=$(mktemp -d)
  printf '%s\n' "$2" >"$tmp/${1##*/}"
  systemd-analyze verify "$tmp/${1##*/}"
  install -m 0644 "$tmp/${1##*/}" "$1"
  rm -r "$tmp"
  systemctl daemon-reload
}
for name in api.service web.service backup.service backup.timer; do
  unit=/etc/systemd/system/crewmunk-$name
  content=$(sed "s/@USER@/$svc/g" "$here/crewmunk-$name.in")
  if [[ -e $R$unit || -L $R$unit ]]; then
    { [[ -f $R$unit && ! -L $R$unit ]] && printf '%s\n' "$content" | cmp -s - "$R$unit"; } ||
      die "$unit differs from crewmunk-$name.in; reconcile it by hand"
    ok "unit: $unit"
  else
    act unit "write $unit" write_unit "$unit" "$content"
  fi
done

echo "result: $([[ $dry == 1 ]] && echo 'dry-run, nothing changed' || echo applied); $planned change(s), $open open item(s)"
echo "not done here: database migrations (no release migrator entrypoint yet), init-workflow-staging, accounts (pnpm staging:accounts; each member enrols TOTP at first sign-in), provider and GitHub secret references, executor, webhook, preview tests, and the restore drill (implementation/E9_STAGING_RUNBOOK.md, S2.2)"
echo "start after those: systemctl enable --now crewmunk-api.service crewmunk-web.service crewmunk-backup.timer"
