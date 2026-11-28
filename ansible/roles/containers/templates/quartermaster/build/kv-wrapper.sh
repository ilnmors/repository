#!/usr/bin/env bash
# Quartermaster wrapper around llama-server (the gemma4-26b-a4b entry). The save/restore themselves are native
# llama.cpp: --slot-save-path enables POST /slots/0?action=save|restore. This script decides when and gates the
# port so a restore always wins the race against a queued request:
#   1. llama-server starts on an internal port (PORT+1000); quartermaster cannot see it there.
#   2. the wrapper waits for /health, restores the saved slot KV, and only then opens PORT as a TCP proxy to it.
#   3. quartermaster's checkEndpoint therefore fails (connection refused) until the restore is done, so a chat
#      sent right after an image/video swap waits for the restored context instead of re-prefilling the prompt.
# Invoked from config.yaml.j2 as
#   env PORT=${PORT} kv-wrapper.sh ${llama} <llama-server flags...> --alias <model id>
# The KV file is named after --alias (<model id>.kv) and lives in /data/cache/kv (rw /data volume, NVMe).
set -u
PORT="${PORT:?PORT env required}"
INTERNAL=$((PORT + 1000))
KV_DIR=/data/cache/kv
LOG="$KV_DIR/wrapper.log"
LLAMA="${1:?llama-server path required}"
shift

ALIAS=""
prev=""
for a in "$@"; do
  [ "$prev" = "--alias" ] && ALIAS="$a"
  case "$a" in --alias=*) ALIAS="${a#--alias=}" ;; esac
  prev="$a"
done
KV_FILE="${ALIAS:-slot0}.kv"

# Drop the macro's --host/--port: llama-server listens internally, the proxy owns PORT.
ARGS=()
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    --port|--host) skip=1 ;;
    --port=*|--host=*) ;;
    *) ARGS+=("$a") ;;
  esac
done

mkdir -p "$KV_DIR"
log() { echo "$(date +%H:%M:%S) [kv-wrapper] $*" >> "$LOG"; }
http() { # method path json-body [base-url]
  python3 - "$1" "${4:-http://127.0.0.1:${INTERNAL}}$2" "$3" <<'PY'
import sys, urllib.request
method, url, payload = sys.argv[1], sys.argv[2], sys.argv[3]
req = urllib.request.Request(url, data=payload.encode() if payload else None,
                             headers={"Content-Type": "application/json"}, method=method)
try:
    r = urllib.request.urlopen(req, timeout=120)
    print(r.status, r.read().decode()[:200])
except Exception as e:
    print("ERR", getattr(e, "code", None), getattr(e, "read", lambda: b"")()[:200])
    sys.exit(1)
PY
}

log "starting llama-server (internal port $INTERNAL, kv $KV_FILE)"
"$LLAMA" "${ARGS[@]}" --host 127.0.0.1 --port "$INTERNAL" --slot-save-path "$KV_DIR" --metrics &
PID=$!

for i in $(seq 1 120); do
  http GET /health "" >/dev/null 2>&1 && break
  if ! kill -0 "$PID" 2>/dev/null; then
    log "llama-server exited during startup"
    wait "$PID" 2>/dev/null
    exit 1
  fi
  sleep 1
done

if [ -s "$KV_DIR/$KV_FILE" ]; then
  if http POST "/slots/0?action=restore" "{\"filename\": \"$KV_FILE\"}" >>"$LOG" 2>&1; then
    log "restored from $KV_DIR/$KV_FILE"
  else
    log "restore failed (stale? continuing fresh)"
  fi
else
  log "no saved KV; starting fresh"
fi

log "opening proxy on $PORT -> $INTERNAL"
python3 - "$PORT" "$INTERNAL" >>"$LOG" 2>&1 <<'PY' &
import asyncio, sys
listen_port, upstream_port = int(sys.argv[1]), int(sys.argv[2])

async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            if writer.can_write_eof():
                writer.write_eof()
        except Exception:
            pass

async def handle(client_reader, client_writer):
    try:
        up_reader, up_writer = await asyncio.open_connection("127.0.0.1", upstream_port)
    except Exception:
        client_writer.close()
        return
    await asyncio.gather(pipe(client_reader, up_writer), pipe(up_reader, client_writer))
    for w in (client_writer, up_writer):
        try:
            w.close()
        except Exception:
            pass

async def main():
    server = await asyncio.start_server(handle, host="127.0.0.1", port=listen_port)
    async with server:
        await server.serve_forever()

asyncio.run(main())
PY
PROXY=$!

# save after each turn: poll the predicted-token counter on the internal port
python3 - "$INTERNAL" "$KV_DIR" "$KV_FILE" "$LOG" <<'PY' &
import sys, time, urllib.request, json
port, kvdir, kvfile, logf = sys.argv[1:5]
metric = "llamacpp:tokens_predicted_total"
last = -1.0
def log(msg):
    with open(logf, "a") as f:
        f.write(time.strftime("%H:%M:%S") + " [kv-saver] " + msg + "\n")
while True:
    time.sleep(1)
    try:
        m = urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5).read().decode()
    except Exception:
        continue
    val = None
    for line in m.splitlines():
        if line.startswith(metric):
            val = float(line.split()[1]); break
    if val is None or val <= last:
        continue
    last = val
    req = urllib.request.Request(f"http://127.0.0.1:{port}/slots/0?action=save",
                                 data=json.dumps({"filename": kvfile}).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=120)
        log(f"saved after turn: {r.read().decode()[:100]}")
    except Exception as e:
        log(f"save failed: {getattr(e, 'code', None)}")
PY
SAVER=$!

save_and_exit() {
  http POST "/slots/0?action=save" "{\"filename\": \"$KV_FILE\"}" >/dev/null 2>&1 \
    && log "trap saved" || log "trap save failed"
  kill -TERM "$PROXY" "$PID" 2>/dev/null
}
trap save_and_exit TERM INT
wait "$PID"
kill "$SAVER" "$PROXY" 2>/dev/null
