#!/usr/bin/env bash
# Sends real packets through the rules of deploy/egress-firewall.sh, inside containers made for this
# run: a router that stands for the server, a client behind it that stands for the gateway, and a
# target that answers for the addresses the browser must not reach. No rule of this machine or of its
# Docker daemon changes: only the router, with NET_ADMIN in its own network namespace, gets them. CI
# runs it; on a laptop:
#
#   scripts/smoke-egress.sh
#
# Another prefix (two runs at once need one each): EGRESS_SMOKE_PREFIX.
set -euo pipefail

cd "$(dirname "$0")/.."

prefix=${EGRESS_SMOKE_PREFIX:-wwebjs-gw}-egress
image=$prefix-tools
router=$prefix-router
client=$prefix-client
target=$prefix-target
lan=$prefix-lan
far=$prefix-far

# The Alpine of the Redis image production runs, so no other pin has to be kept up to date
base=$(sed -n 's/^ *image: \(redis:[^ ]*\)$/\1/p' docker-compose.prod.yml)
test -n "$base"

if [ -n "$(docker ps --all --quiet --filter "name=^$prefix-")" ] ||
  [ -n "$(docker network ls --quiet --filter "name=^$prefix-")" ]; then
  echo "$prefix-* already exists (or Docker cannot say): nothing was touched" >&2
  exit 1
fi

cleanup() {
  status=$?
  docker rm --force "$router" "$client" "$target" >/dev/null 2>&1 || true
  docker network rm "$lan" "$far" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

docker build --quiet --tag "$image" - >/dev/null <<EOF
FROM $base
RUN apk add --no-cache bash iptables ip6tables iproute2
EOF

# Not internal: Docker would drop the packets that cross the router towards an address outside the
# subnet. Only the addresses added below are ever dialled, and each has a route to a container
docker network create "$lan" >/dev/null
docker network create "$far" >/dev/null

start() {
  local name=$1 network=$2
  shift 2
  docker run --detach --name "$name" --network "$network" --cap-add NET_ADMIN "$@" \
    --entrypoint sleep "$image" 600 >/dev/null
}
start "$router" "$lan" --sysctl net.ipv4.ip_forward=1
docker network connect "$far" "$router"
start "$client" "$lan"
start "$target" "$far"

address() { docker inspect --format "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"; }
router_lan=$(address "$router" "$lan")
router_far=$(address "$router" "$far")
client_ip=$(address "$client" "$lan")
target_ip=$(address "$target" "$far")
on() { local name=$1; shift; docker exec "$name" "$@"; }
interface_of() { on "$router" sh -c "ip -o -4 addr show | awk -v a='$1' 'index(\$4, a \"/\") == 1 { print \$2 }'"; }
edge=$(interface_of "$router_lan")
test -n "$edge"

# The addresses the target answers for: metadata services, private ranges, and one public address
metadata=169.254.169.254
azure=168.63.129.16
private=10.99.0.5
home=192.168.99.5
public=11.99.0.5
# Addresses of the client and of the router that are of no container: Docker drops what reaches a
# container's own address from another network
gateway=11.77.0.2
server=11.88.0.1
for ip in $metadata $azure $private $home $public; do
  on "$target" ip addr add "$ip/32" dev lo
  on "$router" ip route add "$ip/32" via "$target_ip"
done
on "$client" ip addr add "$gateway/32" dev lo
on "$client" ip route replace default via "$router_lan" src "$gateway"
on "$router" ip route add "$gateway/32" via "$client_ip"
on "$router" ip addr add "$server/32" dev lo
on "$target" ip route replace default via "$router_far"
for port in 53 80 8080; do
  docker exec --detach "$target" nc -lk -p "$port" -e /bin/cat
done
docker exec --detach "$router" nc -lk -p 9000 -e /bin/cat
docker exec --detach "$client" nc -lk -p 3000 -e /bin/cat

connects() { on "$1" nc -z -w 2 "$2" "$3" >/dev/null 2>&1; }
open() {
  connects "$@" || { echo "egress smoke: $1 should reach $2:$3" >&2; exit 1; }
}
closed() {
  if connects "$@"; then
    echo "egress smoke: $1 reached $2:$3" >&2
    exit 1
  fi
}

# Without the rules everything answers: otherwise a refusal below would prove nothing
for probe in "$metadata 80" "$metadata 8080" "$azure 80" "$private 80" "$private 8080" "$home 80" \
  "$public 80" "$metadata 53" "$router_lan 9000" "$server 9000"; do
  read -r ip port <<<"$probe"
  for _ in 1 2 3 4 5; do
    if connects "$client" "$ip" "$port"; then break; fi
    sleep 1
  done
  open "$client" "$ip" "$port"
done
open "$router" "$gateway" 3000
open "$target" "$gateway" 3000

docker cp deploy/egress-firewall.sh "$router:/egress-firewall.sh" >/dev/null
# The check asks for both bridges: the second one is stood in for by an interface of its own
on "$router" ip link add gw-b type dummy
firewall() {
  docker exec --env EGRESS_EDGE_IF="$edge" --env EGRESS_BACKEND_IF=gw-b \
    --env EGRESS_DNS="$metadata" --env EGRESS_ALLOW="$private:8080 $metadata:8080" \
    "$router" bash /egress-firewall.sh "$@"
}

if firewall check >/dev/null 2>&1; then
  echo 'egress smoke: check passed before any rule was there' >&2
  exit 1
fi
firewall apply
rules=$(on "$router" iptables -S)
firewall apply
test "$(on "$router" iptables -S)" = "$rules"
firewall check

# The metadata services and the private ranges are gone; the public address answers
closed "$client" $metadata 80
closed "$client" $azure 80
closed "$client" $private 80
closed "$client" $home 80
open "$client" $public 80
# The resolver is open on port 53 only, even where it is the metadata address
open "$client" $metadata 53
# EGRESS_ALLOW opens the one private port it names, and never a metadata address
open "$client" $private 8080
closed "$client" $metadata 8080
# Nothing new reaches the server from the bridge; what the server starts is answered
closed "$client" "$router_lan" 9000
closed "$client" "$server" 9000
open "$router" "$gateway" 3000
# A connection that another machine opens towards the gateway is answered too
open "$target" "$gateway" 3000

refused_by_check() {
  if firewall check >/dev/null 2>&1; then
    echo "egress smoke: check passed with $1" >&2
    exit 1
  fi
}

# A rule somebody added makes the check fail, and apply takes it out
on "$router" iptables -I GW-EGRESS 1 -j RETURN
refused_by_check 'a rule that opens everything'
firewall apply
firewall check

# The same rules in another order are not the same filter
on "$router" iptables -D GW-EGRESS -d 169.254.0.0/16 -j REJECT
on "$router" iptables -A GW-EGRESS -d 169.254.0.0/16 -j REJECT
refused_by_check 'rules in another order'
firewall apply
firewall check

# A rule somebody put above a jump lets the traffic through before the filter sees it
for parent in FORWARD DOCKER-USER INPUT; do
  on "$router" iptables -I "$parent" 1 -j ACCEPT
  refused_by_check "an ACCEPT above the jump of $parent"
  firewall apply
  firewall check
  closed "$client" $metadata 80
  closed "$client" "$server" 9000
  on "$router" iptables -D "$parent" -j ACCEPT
done
test "$(on "$router" iptables -S)" = "$rules"

# The settings of the server's file are applied and checked by a run that is given none
on "$router" sh -c "mkdir -p /etc/wwebjs-gateway &&
  printf 'EGRESS_DNS=$metadata\nEGRESS_ALLOW=$private:8080\n' >/etc/wwebjs-gateway/egress.env"
by_hand() {
  docker exec --env EGRESS_EDGE_IF="$edge" --env EGRESS_BACKEND_IF=gw-b "$router" bash /egress-firewall.sh "$@"
}
by_hand apply
by_hand check
open "$client" $private 8080
closed "$client" $metadata 80

# A setting that would slip an option into a rule is refused and changes nothing
if docker exec --env EGRESS_ALLOW='10.0.0.1/0' "$router" bash /egress-firewall.sh apply >/dev/null 2>&1; then
  echo 'egress smoke: a prefix of 0 was accepted' >&2
  exit 1
fi

firewall remove
open "$client" $metadata 80
open "$client" "$router_lan" 9000

echo 'the egress rules close the metadata and private addresses and leave the rest open'
