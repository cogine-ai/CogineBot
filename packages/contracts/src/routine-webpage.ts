import * as z from "zod";

/** DNS and the connection address are checked by the HTTP adapter before each read. */
export const RoutineWebpageUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
    if (!host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":")) return false;
    if (/\.(localhost|local|internal)$/.test(host) || host === "metadata.goog") return false;
    return true;
  }, "Choose a public HTTPS web page.")
  .transform((value) => {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  });
