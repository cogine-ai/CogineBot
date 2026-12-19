#!/bin/sh
# Run on the Docker host. No provider account, network or host directories.
set -eu
desktop=$(docker run -d --rm --network none --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /workspace:rw,nosuid,nodev,mode=1777 \
  "${1:-rakazo/computer:dev}")
trap 'docker stop "$desktop" >/dev/null' EXIT
docker exec -i -e DISPLAY=:1 "$desktop" /bin/sh -es <<'TEST'
cd "$HOME"
mkdir -p .codex
cat >.codex/config.toml <<'EOF'
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:19998/v1"
wire_api = "responses"
requires_openai_auth = false
EOF
cat >/tmp/server.py <<'PY'
import json
from pathlib import Path
from http.server import HTTPServer, BaseHTTPRequestHandler


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        self.server.calls += 1
        if self.server.calls > 6:
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(kind, **fields):
            self.wfile.write(
                ("data: " + json.dumps(dict(type=kind, **fields)) + "\n\n").encode()
            )

        emit("response.created", response={"id": "resp_1"})
        if not Path("/home/rakazo/t3-projects/demo/done").exists():
            emit(
                "response.output_item.done",
                item=dict(
                    type="function_call",
                    call_id="call_1",
                    name="exec_command",
                    arguments=json.dumps(
                        {
                            "cmd": "sed -i 's/a - b/a + b/' add.cjs && node check.cjs && touch done"
                        }
                    ),
                ),
            )
        else:
            emit(
                "response.output_item.done",
                item=dict(
                    type="message",
                    role="assistant",
                    id="msg_2",
                    content=[dict(type="output_text", text="Fixture verified")],
                ),
            )
        emit(
            "response.completed",
            response={"id": "resp_1", "status": "completed", "output": []},
        )


server = HTTPServer(("127.0.0.1", 19998), Handler)
server.calls = 0
server.serve_forever()
PY
python3 /tmp/server.py &
# Start from the desktop first. Neither the disposable HOME nor a parent
# project should intercept the subsequent Bot thread.
for attempt in $(seq 1 30); do
  if grep -Fq '{rakazo-t3 --desktop}' /tmp/fluxbox-home/.fluxbox/menu 2>/dev/null; then break; fi
  sleep 1
done
grep -Fq '{rakazo-t3 --desktop}' /tmp/fluxbox-home/.fluxbox/menu
HOME=/tmp/fluxbox-home rakazo-t3 --desktop &
for attempt in $(seq 1 30); do
  if xdotool search --name 'T3 Code' >/dev/null 2>&1; then break; fi
  sleep 1
done
xdotool search --name 'T3 Code' >/dev/null
pid=$(cat .rakazo-t3/server.pid)
git init -q -b main /workspace/bot/demo
cd /workspace/bot/demo
echo 'module.exports = (a,b) => a - b' >add.cjs
echo 'require("node:assert/strict").equal(require("./add.cjs")(1,2),3)' >check.cjs
git add .
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial
if node check.cjs >/dev/null 2>&1; then exit 1; fi
cd "$HOME"
rakazo-t3 bot start demo codex gpt-6-astra "Fix add and run node check.cjs" >/tmp/launch
thread=$(node -p 'JSON.parse(require("fs").readFileSync("/tmp/launch")).threadId')
for attempt in $(seq 1 30); do
  rakazo-t3 bot show demo "$thread" > /tmp/result
  if node -e 'const r=JSON.parse(require("fs").readFileSync("/tmp/result"));process.exit(r.thread.status==="completed" && JSON.stringify(r.messages).includes("Fixture verified") ? 0 : 1)'; then
    complete=true
    break
  fi
  sleep 1
done
test "${complete:-false}" = true
test "$pid" = "$(cat .rakazo-t3/server.pid)"
test -e t3-projects/demo/done
cd t3-projects/demo
node check.cjs
grep -Fq 'a - b' /workspace/bot/demo/add.cjs
echo 'Offline T3 and Codex edit passed (simulated Responses API)'
TEST
