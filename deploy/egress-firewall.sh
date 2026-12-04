#!/usr/bin/env bash
# Outgoing traffic of the production stack (docs/deploy-vps.md, ADR 0037). The browser of a session
# reaches whatever its container can, and the SSRF guard of the gateway does not see its requests, so
# the server filters them: from the bridge of the gateway nothing private, link-local or of a cloud
# metadata service is forwarded, and nothing new reaches the server itself. Run as root:
#
#   deploy/egress-firewall.sh apply    # install or refresh the rules (safe to repeat)
#   deploy/egress-firewall.sh check    # fail unless every rule is in place
#   deploy/egress-firewall.sh remove
#
# Settings, from the environment, else from /etc/wwebjs-gateway/egress.env (NAME=value lines), so a run
# by hand applies and checks what the unit applied at boot:
#   EGRESS_DNS    IPv4 resolvers the containers may ask on port 53, space separated. Unset: those Docker
#                 gives them: of /etc/resolv.conf, or, where that names loopback ones only, of
#                 /run/systemd/resolve/resolv.conf.
#   EGRESS_ALLOW  private targets that stay open, space separated: address[/prefix][:port] (TCP when a
#                 port is given). For a webhook receiver, a proxy or a database on a private network.
#                 It never opens a metadata or link-local address.
#   EGRESS_EDGE_IF, EGRESS_BACKEND_IF  the bridges of docker-compose.prod.yml (gw-edge, gw-backend).
set -euo pipefail

env_file=${EGRESS_ENV_FILE:-/etc/wwebjs-gateway/egress.env}
resolv_conf=${EGRESS_RESOLV_CONF:-/etc/resolv.conf}
stub_resolv_conf=${EGRESS_STUB_RESOLV_CONF:-/run/systemd/resolve/resolv.conf}

edge=${EGRESS_EDGE_IF:-gw-edge}
backend=${EGRESS_BACKEND_IF:-gw-backend}

# Never forwarded and never opened by EGRESS_ALLOW: where a cloud server hands out credentials
metadata_ranges=(
  169.254.0.0/16
  100.100.100.200/32
  192.0.0.192/32
  168.63.129.16/32
)
# Not forwarded unless EGRESS_ALLOW names the target. With the list above, the IPv4 ranges the SSRF
# guard blocks (src/common/lib/ssrf.ts; tests/ops/egress-firewall.spec.ts holds them equal)
private_ranges=(
  0.0.0.0/8
  10.0.0.0/8
  100.64.0.0/10
  127.0.0.0/8
  172.16.0.0/12
  192.0.0.0/24
  192.0.2.0/24
  192.88.99.0/24
  192.168.0.0/16
  198.18.0.0/15
  198.51.100.0/24
  203.0.113.0/24
  224.0.0.0/4
  240.0.0.0/4
)

fail() {
  echo "egress-firewall: $*" >&2
  exit 1
}

# No leading zeros: some tools read them as octal, and the rule would open another address
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
ipv4="^($octet\.){3}$octet\$"

# The file of the server is read, never run. A variable that is set wins over it; a line that is not
# known stops the run, or a misspelled setting would be dropped without a word
read_settings() {
  local line name value
  [ -e "$env_file" ] || return 0
  [ -r "$env_file" ] || fail "$env_file cannot be read"
  while read -r line || [ -n "$line" ]; do
    if [[ -z $line || $line == '#'* ]]; then continue; fi
    name=${line%%=*}
    value=${line#*=}
    case $name in
      EGRESS_DNS | EGRESS_ALLOW) ;;
      *) fail "$env_file: unknown setting: $name" ;;
    esac
    if [[ $value == \"*\" || $value == \'*\' ]]; then value=${value:1:${#value}-2}; fi
    if [ -z "${!name+set}" ]; then printf -v "$name" '%s' "$value"; fi
  done <"$env_file"
}

# The IPv4 resolvers a file names, loopback ones left out
nameservers() {
  local word
  [ -r "$1" ] || return 0
  while read -r word _; do
    if [[ $word =~ $ipv4 && $word != 127.* ]]; then echo "$word"; fi
  done < <(sed -n 's/^nameserver[[:space:]]*//p' "$1")
}

# What goes into a rule is checked here: a word with a space or a dash in it would be read by
# iptables-restore as more options
resolvers() {
  local word found
  if [ -n "${EGRESS_DNS:-}" ]; then
    for word in $EGRESS_DNS; do
      [[ $word =~ $ipv4 ]] || fail "EGRESS_DNS: $word is not an IPv4 address"
      echo "$word"
    done
    return 0
  fi
  found=$(nameservers "$resolv_conf")
  if [ -z "$found" ]; then found=$(nameservers "$stub_resolv_conf"); fi
  if [ -n "$found" ]; then echo "$found"; fi
}

# One line of options per target of EGRESS_ALLOW
allowed() {
  local entry address port
  for entry in ${EGRESS_ALLOW:-}; do
    address=${entry%%:*}
    port=''
    if [ "$entry" != "$address" ]; then port=${entry#*:}; fi
    [[ ${address%%/*} =~ $ipv4 ]] || fail "EGRESS_ALLOW: $entry is not address[/prefix][:port]"
    if [[ $address == */* ]]; then
      [[ ${address#*/} =~ ^([89]|[12][0-9]|3[0-2])$ ]] || fail "EGRESS_ALLOW: $entry: the prefix is 8 to 32"
    fi
    if [ "$entry" != "${entry%%:*}" ]; then
      [[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail "EGRESS_ALLOW: $entry: bad port"
      echo "-d $address -p tcp -m tcp --dport $port"
    else
      echo "-d $address"
    fi
  done
}

established='-m conntrack --ctstate RELATED,ESTABLISHED -j RETURN'

# The rules of one chain, in order, one per line without `-A <chain>`
dns_rules() {
  local server
  for server in $dns; do
    echo "-d $server -p udp -m udp --dport 53 -j RETURN"
    echo "-d $server -p tcp -m tcp --dport 53 -j RETURN"
  done
}

# Forwarded from the bridge of the gateway: other machines and the metadata address
forward_rules() {
  local range line
  echo "$established"
  # Before the metadata ranges: the resolver of some clouds is the metadata address itself
  dns_rules
  for range in "${metadata_ranges[@]}"; do echo "-d $range -j REJECT"; done
  while read -r line; do
    if [ -n "$line" ]; then echo "$line -j RETURN"; fi
  done <<<"$targets"
  for range in "${private_ranges[@]}"; do echo "-d $range -j REJECT"; done
}

# To the server itself, from either bridge. Replies to what the server started (the reverse proxy
# through the published port) pass
host_rules() {
  local range line
  echo "$established"
  dns_rules
  for range in "${metadata_ranges[@]}"; do echo "-d $range -j REJECT"; done
  while read -r line; do
    if [ -n "$line" ]; then echo "$line -j RETURN"; fi
  done <<<"$targets"
  echo '-j REJECT'
}

# The jumps into our chains: <parent chain> <interface> <our chain>
jumps() {
  echo "DOCKER-USER $edge GW-EGRESS"
  echo "INPUT $edge GW-HOST"
  echo "INPUT $backend GW-HOST"
}

# A kernel booted without IPv6 has no ip6tables to talk to, and no IPv6 traffic to refuse. Any other
# failure of ip6tables stops the run
tools() {
  echo iptables
  if [ ! -d /proc/net ] || [ -e /proc/net/if_inet6 ]; then echo ip6tables; fi
}

# The rules of a chain as the tool lists them, in their order
listed() {
  "$1" -w -S "$2" | sed -n "s/^-A $2 //p"
}

# Puts a jump first, whatever was added above it since: the new copy goes in before the older ones go
# out, so there is no moment without it
raise() {
  local tool=$1 parent=$2 older
  shift 2
  "$tool" -w -I "$parent" 1 "$@"
  while older=$(listed "$tool" "$parent" | grep -nxF -- "$*" | sed -n '2s/:.*//p') && [ -n "$older" ]; do
    "$tool" -w -D "$parent" "$older"
  done
}

# Chains and their rules, in pairs, replaced in one transaction: a refresh never leaves a moment
# without rules
load() {
  local tool=$1 rule
  shift
  {
    echo '*filter'
    while [ "$#" -gt 0 ]; do
      echo ":$1 - [0:0]"
      while read -r rule; do echo "-A $1 $rule"; done <<<"$2"
      shift 2
    done
    echo 'COMMIT'
  } | "$tool-restore" -w --noflush
}

# The jumps of one parent chain, each as the options of its rule
jumps_of() {
  local parent interface chain
  while read -r parent interface chain; do
    if [ "$parent" = "$1" ]; then echo "-i $interface -j $chain"; fi
  done < <(jumps)
}

apply() {
  local tool parent interface chain
  for tool in $(tools); do
    # Before Docker has started (the unit of this folder runs then) the chain is not there yet; Docker
    # keeps one that is
    "$tool" -w -n -L DOCKER-USER >/dev/null 2>&1 || "$tool" -w -N DOCKER-USER
    if [ "$tool" = iptables ]; then
      load "$tool" GW-EGRESS "$(forward_rules)" GW-HOST "$(host_rules)"
    else
      # The bridges carry IPv4 only: whatever IPv6 arrives from them is refused
      load "$tool" GW-EGRESS '-j REJECT' GW-HOST '-j REJECT'
    fi
    # Last to first, so the jumps end up in the order they are listed
    while read -r parent interface chain; do
      raise "$tool" "$parent" -i "$interface" -j "$chain"
    done < <(jumps | sed '1!G;h;$!d')
    raise "$tool" FORWARD -j DOCKER-USER
  done

  if [ -z "$dns" ]; then
    echo 'egress-firewall: no resolver is open: set EGRESS_DNS if the containers cannot resolve names' >&2
  fi
}

# A chain must hold exactly the rules of these settings, in this order. The expected ones are loaded in
# a chain that nothing reaches, so both are compared as the tool itself writes them
same_rules() {
  local tool=$1 chain=$2 expected=$3 actual wanted
  load "$tool" GW-CHECK "$expected"
  wanted=$(listed "$tool" GW-CHECK)
  "$tool" -w -F GW-CHECK
  "$tool" -w -X GW-CHECK
  actual=$(listed "$tool" "$chain" 2>/dev/null) || fail "$tool: there is no chain $chain: run apply"
  [ "$actual" = "$wanted" ] || fail "$tool: $chain does not hold the rules of these settings: run apply"
}

# Nothing may stand above a jump: it could let the traffic through before the filter sees it
first_in() {
  local tool=$1 parent=$2 expected=$3 count
  count=$(grep -c . <<<"$expected")
  [ "$(listed "$tool" "$parent" | head -n "$count")" = "$expected" ] ||
    fail "$tool: the jumps are not first in $parent: run apply"
}

check() {
  local tool parent interface
  for interface in "$edge" "$backend"; do
    [ -e "/sys/class/net/$interface" ] || fail "there is no interface $interface: is the stack up?"
  done
  for tool in $(tools); do
    if [ "$tool" = iptables ]; then
      same_rules "$tool" GW-EGRESS "$(forward_rules)"
      same_rules "$tool" GW-HOST "$(host_rules)"
    else
      same_rules "$tool" GW-EGRESS '-j REJECT'
      same_rules "$tool" GW-HOST '-j REJECT'
    fi
    first_in "$tool" FORWARD '-j DOCKER-USER'
    for parent in DOCKER-USER INPUT; do first_in "$tool" "$parent" "$(jumps_of "$parent")"; done
  done
  echo 'egress-firewall: the rules are in place'
}

remove() {
  local tool parent interface chain
  for tool in $(tools); do
    while read -r parent interface chain; do
      while "$tool" -w -D "$parent" -i "$interface" -j "$chain" 2>/dev/null; do :; done
    done < <(jumps)
    for chain in GW-EGRESS GW-HOST; do
      if "$tool" -w -n -L "$chain" >/dev/null 2>&1; then
        "$tool" -w -F "$chain"
        "$tool" -w -X "$chain"
      fi
    done
  done
}

command=${1:-}
case $command in
  apply | check)
    read_settings
    # Read once, and a bad value stops the run before a rule changes
    dns=$(resolvers)
    targets=$(allowed)
    "$command"
    ;;
  remove) remove ;;
  *) fail 'usage: egress-firewall.sh apply|check|remove' ;;
esac
