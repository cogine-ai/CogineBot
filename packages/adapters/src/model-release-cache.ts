import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImageModelOption, ModelCatalogEntry } from "@rakazo/contracts";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";
import { extractDates } from "./model-release-dates.js";

const DAY = 86_400_000;
const RETRY = 15 * 60_000;
// Refresh snapshots built with the old resolver, keeping them available offline.
const RESOLVER_VERSION = 3;
const snapshot = z.object({
  version: z.int().optional(),
  fetchedAt: z.int().nonnegative(),
  dates: z.record(z.string(), z.iso.date()),
});

type Options = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
};

/** One public, date-only cache per API instance. Refresh on use, never on a timer. */
export class ModelReleaseCache {
  private readonly path: string;
  private readonly now: () => number;
  private dates?: Record<string, string>;
  private nextRefresh = 0;
  private migrating = false;
  private loaded?: Promise<void>;
  private pending?: Promise<void>;

  constructor(
    private readonly dir: string,
    private readonly options: Options = {},
  ) {
    this.path = join(dir, "model-releases.json");
    this.now = options.now ?? Date.now;
  }

  private async ensureDates() {
    this.loaded ??= this.load();
    await this.loaded;
    if (this.now() >= this.nextRefresh) {
      this.pending ??= this.refresh().finally(() => {
        this.pending = undefined;
        this.migrating = false;
      });
      // Bound the first load after a resolver change. Ordinary stale reads never wait.
      if (!this.dates || this.migrating) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          void this.pending?.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  }

  async annotateImages(options: readonly ImageModelOption[]) {
    await this.ensureDates();
    return options.map((option) => {
      const releaseDate = this.dates?.[`${option.provider}/${option.modelId}`];
      return releaseDate ? { ...option, releaseDate } : option;
    });
  }

  async annotate(entries: readonly ModelCatalogEntry[]) {
    await this.ensureDates();
    return entries.map((entry) => {
      const releaseDate = this.dates?.[`${entry.provider}/${entry.id}`];
      return !entry.placeholder && releaseDate ? { ...entry, releaseDate } : entry;
    });
  }

  private async load() {
    try {
      const data = snapshot.parse(JSON.parse(await readFile(this.path, "utf8")));
      const today = new Date(this.now()).toISOString().slice(0, 10);
      const dates = Object.values(data.dates);
      if (
        data.fetchedAt > this.now() ||
        !dates.length ||
        dates.some((date) => date <= "1970-01-01" || date > today)
      )
        return;
      this.dates = data.dates;
      this.migrating = data.version !== RESOLVER_VERSION;
      if (!this.migrating) this.nextRefresh = data.fetchedAt + DAY;
    } catch {
      // Missing or corrupt cache: a cold offline start leaves dates unknown.
    }
  }

  private async refresh() {
    try {
      const signal = AbortSignal.timeout(10_000);
      const response = await (this.options.fetch ?? fetch)("https://models.dev/catalog.json", {
        credentials: "omit",
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        cancelResponseBody(response);
        return;
      }
      const payload = await readBoundedJsonResponse(response, 24 * 1024 * 1024, signal);
      const fetchedAt = this.now();
      const dates = extractDates(
        payload,
        new Date(fetchedAt).toISOString().slice(0, 10),
        this.dates,
      );
      if (!dates) return;
      this.dates = dates;
      this.nextRefresh = fetchedAt + DAY;
      await mkdir(this.dir, { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ version: RESOLVER_VERSION, fetchedAt, dates }), {
          flag: "wx",
        });
        await rename(temp, this.path);
      } catch {
        await unlink(temp).catch(() => {});
      }
    } catch {
      // Network and disk availability must never gate model selection.
    } finally {
      if (this.nextRefresh <= this.now()) this.nextRefresh = this.now() + RETRY;
    }
  }
}
