import { readFile, stat } from "node:fs/promises";

export class T3TokenUnavailable extends Error {}

export async function readT3EventsToken(file: string): Promise<string> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new T3TokenUnavailable("The T3 events token file is missing.");
  if (info.mode & 0o077) {
    throw new T3TokenUnavailable("The T3 events token file must be mode 0600.");
  }
  const token = (await readFile(file, "utf8")).trim();
  if (!token) throw new T3TokenUnavailable("The T3 events token file is empty.");
  return token;
}

export function parseT3EventsOrigin(raw: string | undefined): string | undefined {
  const origin = URL.parse(raw ?? "");
  return origin && /^https?:$/.test(origin.protocol) && origin.href === `${origin.origin}/`
    ? origin.origin
    : undefined;
}
