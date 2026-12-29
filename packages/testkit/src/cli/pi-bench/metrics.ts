import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export function validate(
  s: {
    calls: number;
    settled: number;
    requests: number;
    writes: number;
    hash: string;
    expected: string;
  },
  requests: number,
  writes: number,
) {
  assert.equal(s.requests, requests, "wire attempts");
  assert.equal(s.calls, requests, "reservations");
  assert.equal(s.settled, requests, "settlements");
  assert.equal(s.writes, writes, "writes");
  assert.equal(s.hash, s.expected, "file digest");
}
export function percentile(values: number[], p: number) {
  assert(values.length);
  return [...values].sort((a, b) => a - b)[Math.ceil((values.length * p) / 100) - 1]!;
}
export function digest(input: string | Buffer) {
  return createHash("sha256").update(input).digest("hex");
}
export const scenarios = [
  "text",
  "slow",
  "chat-1",
  "messages-1",
  "chat-16",
  "messages-16",
  "chat-90",
  "messages-90",
  "chat-90-fine",
  "messages-90-fine",
  "chat-256",
  "messages-256",
  "chat-500",
  "messages-500",
  "mixed-1",
  "mixed-4",
  "history",
  "abort",
  "429",
  "503",
  "disconnect",
  "silent",
  "fallback",
];
export function config(name: string, full: boolean) {
  assert(scenarios.includes(name));
  const [kind, size, fine] = name.split("-");
  const kib = kind === "mixed" ? 90 : Number(size ?? 0);
  const regular = name === "text" || kind === "mixed" || kib === 1;
  const large = kib >= 256;
  const groups = full ? (regular || large ? 5 : kib >= 90 ? 2 : 1) : 1;
  const samples = full ? (regular ? 20 : large ? 1 : 5) : 1;
  return {
    name,
    kib,
    groups,
    samples,
    warm: full ? (regular ? 3 : large ? 0 : 1) : 0,
    fragment: fine ? 32 : 256,
    lanes: kind === "mixed" ? Number(size) + 1 : 1,
    messages: kind === "messages",
  };
}
export type Config = ReturnType<typeof config>;
export function payload(kib: number, lane: number) {
  const line = "file " + lane + ' "hello" 你好\\\n';
  const bytes = kib * 1024;
  const block = Buffer.byteLength(line);
  return line.repeat(Math.floor(bytes / block)) + "x".repeat(bytes % block);
}
export const answer = "0123456789abcdef".repeat(64);
export type Result = {
  hash: string;
  observedRss: number;
  ms: number;
  firstMs: number;
  cpu: number;
  rss: number;
  lag: number;
  tasks: number;
  bytes: number;
  requests: number;
  writes: number;
  settled: number;
  tokens: number;
  lanes: number[];
  cancelMs: number;
};
export type Report = {
  environment: Record<string, string>;
  version: string;
  lock: string;
  patch: string;
  revision: string;
  results: Record<string, Result[]>;
  failures: string[];
};
