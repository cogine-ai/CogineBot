# Work pool owner message replay

Run from the repository root with the existing local PostgreSQL instance and free ports for the test API and web server.

```sh
E2E_POSTGRES=local \
OWNER_MESSAGE_REPLAY_CASES="$PWD/packages/testkit/fixtures/work-pool/owner-message-cases.json" \
OWNER_MESSAGE_REPLAY_VERIFY=1 \
pnpm test:e2e -- --sandbox=fake --runtime=scripted --spec=owner-message-replay.spec.ts
```

The scripted replay exercises the real work-pool and Bot-to-Bot delivery routes with identical model output. The board server supplies synthetic GitHub GraphQL data. The Expo transport records the serialized title and body. Playwright saves the text and links it reads from the app, including rendered choices, to `observed.json` alongside screenshots.

For a same-input model comparison, run a local OpenAI-compatible endpoint on `127.0.0.1:14622` with the model exposed as `owner-replay`. Set `OWNER_MESSAGE_REPLAY_MODEL=http://127.0.0.1:14622/v1/chat/completions`, select `--runtime=pi`, and leave `OWNER_MESSAGE_REPLAY_VERIFY` unset to capture outcomes even if the model omits a case. Copy the replay spec, harness, and fixture adapter to a clean baseline snapshot. Keep the case file, model weights, server, and sampling settings identical. The Pi runtime calls the local endpoint with temperature zero and seed 7813. Compare observed outcomes separately from the scripted assertions.
