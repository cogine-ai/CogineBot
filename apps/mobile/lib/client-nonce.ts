export function newClientNonce(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  );
}
