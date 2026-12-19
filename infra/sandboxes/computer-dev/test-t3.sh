#!/bin/sh
# Run on the Docker host. No provider account, network or host directories.
set -eu
docker run --rm -i --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --tmpfs /workspace:rw,nosuid,nodev,mode=1777 \
  --tmpfs /home/rakazo:rw,nosuid,nodev,mode=1777 \
  -e LD_PRELOAD= -e HOME=/home/rakazo --entrypoint /bin/sh "${1:-rakazo/computer:dev}" -es <<'TEST'
t3 --version
codex --version
git init -q -b main /workspace/bot/demo
cd /workspace/bot/demo
echo original > sample
git add sample
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial
cd "$HOME"
test "$(rakazo-t3 bot list demo)" = "[]"
test "$(cat t3-projects/demo/sample)" = original
echo changed > t3-projects/demo/sample
test "$(cat /workspace/bot/demo/sample)" = original
test -z "$(git -C t3-projects/demo remote)"
if rakazo-t3 bot list ../demo; then exit 1; fi
if rakazo-t3 bot show demo mcp:unknown; then exit 1; fi
rakazo-t3 bot start demo codex gpt-5.4 'Offline smoke test' > /tmp/launch
thread=$(node -p 'JSON.parse(require("fs").readFileSync("/tmp/launch")).threadId')
rakazo-t3 bot show demo "$thread" > /tmp/show
grep -Fq "$thread" /tmp/show
rakazo-t3 bot send demo "$thread" 'Second message' > /tmp/send
grep -Fq "$thread" /tmp/send
cp -r /workspace/bot/demo /workspace/bot/other
test "$(rakazo-t3 bot list other)" = "[]"
if rakazo-t3 bot show other "$thread"; then exit 1; fi
kill -TERM "$(cat "$HOME/.rakazo-t3/server.pid")"
sleep 2
rakazo-t3 bot list demo > /tmp/graceful
grep -Fq "$thread" /tmp/graceful
kill -KILL "$(cat "$HOME/.rakazo-t3/server.pid")"
sleep 1
rakazo-t3 bot list demo > /tmp/restored
grep -Fq "$thread" /tmp/restored
test "$(cat t3-projects/demo/sample)" = changed
echo 'T3 cloud smoke passed'
TEST
