#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="flight-recorder:image-proof"
NAME="fr-image-proof-$$"
FIXTURE="$ROOT/test/fixtures/fmhome"

pass() {
  printf 'PASS: %s\n' "$1"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  if docker inspect "$NAME" >/dev/null 2>&1; then
    docker logs "$NAME" >&2 2>/dev/null || true
  fi
  exit 1
}

cleanup() {
  docker rm --force "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker CLI not found"
command -v node >/dev/null 2>&1 || fail "Node is required for HTTP checks"
docker info >/dev/null 2>&1 || fail "docker daemon is not reachable"
[ -d "$FIXTURE" ] || fail "fixture home is missing: $FIXTURE"

docker build --tag "$IMAGE" "$ROOT" || fail "image build failed"
pass "image builds from the repository"

IMAGE_USER="$(docker image inspect --format '{{.Config.User}}' "$IMAGE")" || fail "cannot inspect image user"
[ "$IMAGE_USER" = "1000:1000" ] || fail "image user is '$IMAGE_USER', expected 1000:1000"
pass "image declares user 1000:1000"

docker run --detach \
  --name "$NAME" \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --publish 127.0.0.1::4317 \
  --volume "$FIXTURE:/home-data:ro" \
  "$IMAGE" >/dev/null || fail "container failed to start"
pass "container starts with a read-only root filesystem, dropped capabilities, and no-new-privileges"

CAP_DROP="$(docker inspect --format '{{json .HostConfig.CapDrop}}' "$NAME")" || fail "cannot inspect container capabilities"
[ "$CAP_DROP" = '["ALL"]' ] || fail "container capabilities are '$CAP_DROP', expected ALL dropped"
SECURITY_OPT="$(docker inspect --format '{{json .HostConfig.SecurityOpt}}' "$NAME")" || fail "cannot inspect container security options"
case "$SECURITY_OPT" in
  *'"no-new-privileges:true"'*) ;;
  *) fail "container security options are '$SECURITY_OPT', expected no-new-privileges:true" ;;
esac
pass "container runs with all capabilities dropped and no-new-privileges"


READONLY="$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$NAME")" || fail "cannot inspect container"
[ "$READONLY" = "true" ] || fail "container root filesystem is not read-only"
docker exec "$NAME" node -e 'try { require("node:fs").writeFileSync("/image-proof-write", "probe"); process.exit(1); } catch (err) { process.exit(err.code === "EROFS" || err.code === "EACCES" ? 0 : 1); }' >/dev/null 2>&1 || fail "root filesystem accepted a write"
pass "root filesystem rejects writes"

MOUNT_RW="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home-data"}}{{.RW}}{{end}}{{end}}' "$NAME")" || fail "cannot inspect mounts"
[ "$MOUNT_RW" = "false" ] || fail "/home-data mount RW flag is '$MOUNT_RW', expected false"
docker exec "$NAME" node -e 'try { require("node:fs").writeFileSync("/home-data/image-proof-write", "probe"); process.exit(1); } catch (err) { process.exit(err.code === "EROFS" || err.code === "EACCES" ? 0 : 1); }' >/dev/null 2>&1 || fail "home mount accepted a write"
pass "/home-data is mounted read-only"

PID1_IDS="$(docker exec "$NAME" node -e 'const fs = require("node:fs"); const status = fs.readFileSync("/proc/1/status", "utf8"); const uid = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status); const gid = /^Gid:\s+(\d+)\s+(\d+)/m.exec(status); process.stdout.write([uid[1], uid[2], gid[1], gid[2]].join(":"));')" || fail "cannot read PID 1 ids"
[ "$PID1_IDS" = "1000:1000:1000:1000" ] || fail "PID 1 runs as '$PID1_IDS', expected 1000:1000:1000:1000"
pass "PID 1 runs as uid 1000 and gid 1000"

http_get() {
  node --input-type=module -e '
    const response = await fetch(process.argv[1], { signal: AbortSignal.timeout(5000) });
    if (!response.ok) process.exit(1);
    process.stdout.write(await response.text());
  ' "$1"
}

PORT="$(docker port "$NAME" 4317/tcp | head -n 1 | awk -F: '{print $NF}')" || fail "cannot read published port"
[ -n "$PORT" ] || fail "container port 4317 is not published"
BASE="http://127.0.0.1:$PORT"

SNAPSHOT=""
for _ in $(seq 1 60); do
  if SNAPSHOT="$(http_get "$BASE/api/snapshot" 2>/dev/null)"; then
    break
  fi
  SNAPSHOT=""
  sleep 0.5
done
[ -n "$SNAPSHOT" ] || fail "/api/snapshot did not respond through the published port"
node -e '
  const { tasks } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (!Array.isArray(tasks) || !tasks.some((task) => task?.name === "kite-alpha")) process.exit(1);
' <<< "$SNAPSHOT" || fail "/api/snapshot does not include kite-alpha in tasks"
pass "/api/snapshot returns fixture data through the published port"

HEALTH_BODY="$(http_get "$BASE/api/health" 2>/dev/null)" || fail "/api/health did not respond through the published port"
node -e '
  const { errorCount } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (errorCount !== 7) process.exit(1);
' <<< "$HEALTH_BODY" || fail "/api/health did not report seven fixture errors"
pass "/api/health reports seven fixture errors through the published port"

HEALTH_STATUS=""
for _ in $(seq 1 60); do
  RUNNING="$(docker inspect --format '{{.State.Running}}' "$NAME")" || fail "cannot inspect container"
  [ "$RUNNING" = "true" ] || fail "container exited before the health check passed"
  HEALTH_STATUS="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME")" || fail "cannot inspect container health"
  [ "$HEALTH_STATUS" = "healthy" ] && break
  [ "$HEALTH_STATUS" = "unhealthy" ] && fail "container health check reported unhealthy"
  sleep 1
done
[ "$HEALTH_STATUS" = "healthy" ] || fail "container did not become healthy (last status: $HEALTH_STATUS)"
pass "Docker health check is healthy"

TIMEFORMAT='%R'
if ! STOP_SECONDS="$( { time docker stop --time 2 "$NAME" >/dev/null; } 2>&1 )"; then
  fail "docker stop failed"
fi
awk -v seconds="$STOP_SECONDS" 'BEGIN { exit !(seconds <= 2.0) }' || fail "SIGTERM stop took ${STOP_SECONDS}s, expected at most 2s"
EXIT_CODE="$(docker inspect --format '{{.State.ExitCode}}' "$NAME")" || fail "cannot inspect container exit code"
[ "$EXIT_CODE" = "0" ] || fail "container exit code after SIGTERM was $EXIT_CODE, expected 0"
pass "SIGTERM stops the container in ${STOP_SECONDS}s with exit code 0"
