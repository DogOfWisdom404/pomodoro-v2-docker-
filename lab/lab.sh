#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Multi-node Docker Swarm lab on ONE machine, using Docker-in-Docker.
#
# Every "node" is a privileged docker:dind container running its own Docker
# daemon, joined into one swarm. This gives a real multi-node cluster (overlay
# network, routing mesh, scheduling across nodes) without needing VMs.
#
#   ./lab/lab.sh up [nodes]        create the cluster and deploy the stack (default 3 nodes)
#   ./lab/lab.sh deploy            (re)deploy the stack onto an existing lab
#   ./lab/lab.sh status            nodes, services and replication state
#   ./lab/lab.sh sql <svc> "<q>"   run SQL inside db1 or db2
#   ./lab/lab.sh stop <svc>        simulate a crash: scale a service to 0
#   ./lab/lab.sh promote <svc>     promote that replica to primary (manual failover)
#   ./lab/lab.sh rejoin <svc> <peer>   re-create <svc> as a replica of <peer>
#   ./lab/lab.sh down              destroy the whole lab
#
# Needs: Docker, bash (Git Bash on Windows, WSL, Linux or macOS). The app is
# then available at http://localhost:8080
# ---------------------------------------------------------------------------
set -eu
export MSYS_NO_PATHCONV=1   # keep Git Bash from rewriting /paths passed to docker

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# docker.exe on Windows needs a native path (C:/...) for files, not Git Bash's /c/...
ROOT_NATIVE="$(cygpath -m "$ROOT" 2>/dev/null || echo "$ROOT")"
NET=pomodoro-lab
REGISTRY=lab-registry
STACK=pomodoro
HOST_PORT=8080

# Images the stack needs: <name>:<tag> as built locally under the Docker Hub prefix.
HUB_PREFIX="${HUB_PREFIX:-dogofwisdom404}"
IMAGES="pomodoro-frontend:v2 pomodoro-backend:v3 pomodoro-db:v1"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
mgr() { docker exec lab-node1 docker "$@"; }
node_count() { docker ps -q --filter "name=^lab-node" | wc -l | tr -d ' '; }

# Which lab node hosts a database service (its data lives in a local volume there).
node_for() {
  if [ "$(node_count)" = "1" ]; then echo lab-node1; return; fi
  case "$1" in db1) echo lab-node2 ;; db2) echo lab-node3 ;; *) echo "unknown db service: $1" >&2; exit 1 ;; esac
}
volume_for() { case "$1" in db1) echo "${STACK}_pgdata" ;; db2) echo "${STACK}_pgdata2" ;; esac; }

# Run a command inside the (single) running container of a db service.
db_exec() {
  local svc="$1"; shift
  local node cid
  node="$(node_for "$svc")"
  cid="$(docker exec "$node" docker ps -q --filter "name=${STACK}_${svc}\." | head -1)"
  [ -n "$cid" ] || { echo "no running container for $svc" >&2; return 1; }
  docker exec "$node" docker exec "$cid" "$@"
}
psql_in() { local svc="$1"; shift; db_exec "$svc" psql -U myuser -d pomodoro -v ON_ERROR_STOP=1 "$@"; }

wait_for() { # wait_for "<description>" <command...>
  local what="$1"; shift
  for _ in $(seq 1 90); do "$@" >/dev/null 2>&1 && return 0; sleep 2; done
  echo "timed out waiting for: $what" >&2; return 1
}

# True when <svc> is the primary and has a replica in "streaming" state.
streaming_on() {
  psql_in "$1" -tAc "select count(*) from pg_stat_replication where state='streaming'" 2>/dev/null | grep -q '^[1-9]'
}

# True when no container of <svc> is running any more.
is_stopped() {
  local node; node="$(node_for "$1")"
  [ -z "$(docker exec "$node" docker ps -q --filter "name=${STACK}_$1\." 2>/dev/null)" ]
}

services_ready() {
  local out; out="$(mgr service ls --format '{{.Replicas}}')"
  [ -n "$out" ] && ! echo "$out" | awk -F'[/ ]' '$1!=$2 {bad=1} END{exit !bad}'
}

cmd_up() {
  local n="${1:-3}"
  case "$n" in 1|3|4|5) ;; *) echo "nodes must be 1, or 3 or more" >&2; exit 1 ;; esac

  log "Creating network and local image registry"
  docker network create "$NET" >/dev/null 2>&1 || true
  docker rm -f "$REGISTRY" >/dev/null 2>&1 || true
  docker run -d --name "$REGISTRY" --network "$NET" -p 5001:5000 registry:2 >/dev/null

  log "Starting $n Docker-in-Docker node(s)"
  for i in $(seq 1 "$n"); do
    local ports=""; [ "$i" = 1 ] && ports="-p ${HOST_PORT}:80"
    docker rm -f "lab-node$i" >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    docker run -d --privileged --name "lab-node$i" --hostname "lab-node$i" --network "$NET" $ports \
      -e DOCKER_TLS_CERTDIR= docker:dind --insecure-registry "${REGISTRY}:5000" >/dev/null
  done
  for i in $(seq 1 "$n"); do wait_for "lab-node$i daemon" docker exec "lab-node$i" docker info; done

  log "Forming the swarm (lab-node1 is the manager)"
  local ip token
  ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" lab-node1)"
  mgr swarm init --advertise-addr "$ip" >/dev/null
  token="$(mgr swarm join-token -q worker)"
  for i in $(seq 2 "$n"); do
    docker exec "lab-node$i" docker swarm join --token "$token" "$ip:2377" >/dev/null
  done
  if [ "$n" = 1 ]; then
    mgr node update --label-add db1=true --label-add db2=true lab-node1 >/dev/null
  else
    mgr node update --label-add db1=true lab-node2 >/dev/null
    mgr node update --label-add db2=true lab-node3 >/dev/null
  fi
  mgr node ls

  log "Publishing the images to the lab registry"
  for img in $IMAGES; do
    docker image inspect "${HUB_PREFIX}/${img}" >/dev/null 2>&1 \
      || { echo "image ${HUB_PREFIX}/${img} not found - build it first (see docs/REPLICATION.md)" >&2; exit 1; }
    docker tag "${HUB_PREFIX}/${img}" "localhost:5001/${img}"
    docker push -q "localhost:5001/${img}" >/dev/null
    echo "pushed ${img}"
  done

  cmd_deploy
}

cmd_deploy() {
  log "Deploying the stack"
  docker exec lab-node1 mkdir -p /stack/secrets
  docker cp "$ROOT_NATIVE/docker-stack.yml" lab-node1:/stack/docker-stack.yml
  docker exec lab-node1 sh -c 'cd /stack/secrets && for f in db_password jwt_secret; do
      [ -f $f.txt ] || head -c 48 /dev/urandom | base64 | tr -d "/+=\n" | cut -c1-40 > $f.txt; done'
  docker exec -e IMAGE_PREFIX="${REGISTRY}:5000" lab-node1 docker stack deploy -c /stack/docker-stack.yml "$STACK"

  log "Waiting for all services to be up (first start pulls images on every node)"
  wait_for "services" services_ready
  wait_for "replication to start" streaming_on db1 || true
  cmd_status
  echo
  echo "Ready:  http://localhost:${HOST_PORT}   (demo login: demo / demo12345)"
}

cmd_status() {
  log "Nodes"
  mgr node ls
  log "Services"
  mgr service ls
  log "Where the tasks run"
  mgr stack ps "$STACK" --filter desired-state=running --format 'table {{.Name}}\t{{.Node}}\t{{.CurrentState}}'
  log "Database roles"
  for svc in db1 db2; do
    local r
    r="$(psql_in "$svc" -tAc "select case when pg_is_in_recovery() then 'REPLICA (read-only)' else 'PRIMARY (read/write)' end" 2>/dev/null || echo 'not running')"
    printf '  %-4s %s\n' "$svc" "$r"
  done
  for svc in db1 db2; do
    if psql_in "$svc" -tAc 'select not pg_is_in_recovery()' 2>/dev/null | grep -q t; then
      echo; echo "  Replication as seen from $svc:"
      psql_in "$svc" -c "select application_name as replica, state, sync_state, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) as lag_bytes from pg_stat_replication" \
        -c "show synchronous_standby_names" 2>/dev/null | sed 's/^/  /' || true
    fi
  done
}

cmd_sql() { local svc="$1"; shift; psql_in "$svc" -c "$*"; }

cmd_stop() { log "Stopping $1 (simulated crash)"; mgr service scale "${STACK}_$1=0"; }

cmd_promote() {
  local svc="$1"
  log "Promoting $svc to primary"
  psql_in "$svc" -tAc "select pg_promote(wait => true, wait_seconds => 30)"
  # The promoted node has nobody to replicate to yet. Keeping synchronous
  # replication on would block every commit, so run degraded (asynchronous)
  # until a replica has rejoined.
  psql_in "$svc" -q -c "ALTER SYSTEM SET synchronous_standby_names = ''" -c "SELECT pg_reload_conf()" >/dev/null
  echo "$svc is now the primary (synchronous replication off until a replica rejoins)."
}

cmd_rejoin() {
  local svc="$1" peer="$2" node vol
  node="$(node_for "$svc")"; vol="$(volume_for "$svc")"
  log "Re-creating $svc as a replica of $peer"
  mgr service scale "${STACK}_${svc}=0" >/dev/null
  wait_for "$svc to stop" is_stopped "$svc"
  # The old data may contain writes the new primary never saw: discard it and re-clone.
  docker exec "$node" docker volume rm "$vol" >/dev/null 2>&1 || true
  mgr service update --env-add DB_ROLE=replica --env-add "DB_PEER=$peer" --env-add "DB_APP_NAME=$svc" "${STACK}_${svc}" >/dev/null
  mgr service scale "${STACK}_${svc}=1" >/dev/null
  wait_for "$svc to stream from $peer" streaming_on "$peer"
  psql_in "$peer" -q -c "ALTER SYSTEM SET synchronous_standby_names = '*'" -c "SELECT pg_reload_conf()" >/dev/null
  echo "$svc is replicating from $peer again; synchronous replication re-enabled."
}

cmd_down() {
  log "Destroying the lab"
  docker rm -f -v $(docker ps -aq --filter "name=^lab-node") "$REGISTRY" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  echo "done"
}

case "${1:-}" in
  up)      shift; cmd_up "$@" ;;
  deploy)  cmd_deploy ;;
  status)  cmd_status ;;
  sql)     shift; cmd_sql "$@" ;;
  stop)    shift; cmd_stop "$@" ;;
  promote) shift; cmd_promote "$@" ;;
  rejoin)  shift; cmd_rejoin "$@" ;;
  down)    cmd_down ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
