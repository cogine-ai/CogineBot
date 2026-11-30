const whiteHex = /^#(?:fff|ffffff)$/i;
const rgbHex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isWhiteBotColor(hex: string): boolean {
  return whiteHex.test(hex);
}

function linearChannel(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function hexChannel(channel: number): string {
  const srgb = channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, srgb)) * 255)
    .toString(16)
    .padStart(2, "0");
}

/** Adjust display lightness and chroma in OKLab while preserving the stored hue. */
export function botDisplayColor(hex: string, appearance: "fill" | "dark-name" = "fill"): string {
  if (isWhiteBotColor(hex) || !rgbHex.test(hex)) return hex;
  const digits = hex.length === 4 ? hex.slice(1).replace(/./g, "$&$&") : hex.slice(1);
  const rgb = Number.parseInt(digits, 16);
  const red = linearChannel((rgb >> 16) / 255);
  const green = linearChannel(((rgb >> 8) & 255) / 255);
  const blue = linearChannel((rgb & 255) / 255);

  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  // Scaling both axes increases chroma without converting near-grey hues to an angle.
  const a = (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s) * 1.05;
  const b = (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s) * 1.05;

  const lightness = appearance === "dark-name" ? 0.74 : 0.64;
  const nextL = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const nextM = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const nextS = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channels = [
    4.0767416621 * nextL - 3.3077115913 * nextM + 0.2309699292 * nextS,
    -1.2684380046 * nextL + 2.6097574011 * nextM - 0.3413193965 * nextS,
    -0.0041960863 * nextL - 0.7034186147 * nextM + 1.707614701 * nextS,
  ];
  return `#${channels.map(hexChannel).join("").toUpperCase()}`;
}
