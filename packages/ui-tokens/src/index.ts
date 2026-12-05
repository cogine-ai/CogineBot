export { botDisplayColor, isWhiteBotColor } from "./bot-display-color.js";

export const APPEARANCE_PREFERENCES = ["system", "light", "dark"] as const;

export type AppearancePreference = (typeof APPEARANCE_PREFERENCES)[number];

export type ResolvedAppearance = "light" | "dark";

export const UI_APPEARANCE_STORAGE_KEY = "rakazo.uiAppearance";

/**
 * Semantic palette shared by web, Electron, and Expo. Names follow the shadcn
 * convention so the same slot means the same thing on every surface: a `border`
 * is always a border and never a fill.
 */
export type ColorTokens = {
  background: string;
  foreground: string;
  fg2: string;
  card: string;
  cardForeground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  chatUser: string;
  chatUserForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  destructiveForeground: string;
  border: string;
  input: string;
  ring: string;
  sidebar: string;
  sidebarForeground: string;
  sidebarBorder: string;
  sidebarAccent: string;
  sidebarAccentForeground: string;
  sidebarHover: string;
  link: string;
  /** Backing behind a link's site icon. White in both themes so dark logos stay visible. */
  faviconPlate: string;
  success: string;
  warning: string;
  statusWorking: string;
  overlay: string;
  scrollbar: string;
  scrollbarHover: string;
  pageIconSheet: string;
  pageIconEdge: string;
  pageIconFold: string;
  pageIconLine: string;
  pageIconLineSoft: string;
  pageTile: string;
  pageTileEdge: string;
  pageTileLine: string;
};

export const darkTokens = {
  background: "#0B0C0E",
  foreground: "#ECECEE",
  fg2: "#A3A6AD",
  card: "#141518",
  cardForeground: "#ECECEE",
  popover: "#141518",
  popoverForeground: "#ECECEE",
  primary: "#F1F1EF",
  primaryForeground: "#0B0C0E",
  secondary: "#18191E",
  secondaryForeground: "#ECECEE",
  chatUser: "#22242B",
  chatUserForeground: "#ECECEE",
  muted: "#141518",
  mutedForeground: "#85858A",
  accent: "#1A1B20",
  accentForeground: "#ECECEE",
  destructive: "#EF4444",
  destructiveForeground: "#FFFFFF",
  border: "#1E2026",
  input: "#26282E",
  ring: "#3B82F6",
  sidebar: "#111215",
  sidebarForeground: "#ECECEE",
  sidebarBorder: "#1E2026",
  sidebarAccent: "#1A1B20",
  sidebarAccentForeground: "#ECECEE",
  sidebarHover: "#16171B",
  link: "#3B82F6",
  faviconPlate: "#FFFFFF",
  success: "#4ECB71",
  warning: "#E9C46A",
  statusWorking: "#3B82F6",
  overlay: "rgba(4, 4, 5, 0.72)",
  scrollbar: "#1E2026",
  scrollbarHover: "#2E313A",
  pageIconSheet: "#2C2C2E",
  pageIconEdge: "#363638",
  pageIconFold: "#3C3C3E",
  pageIconLine: "#6F6F71",
  pageIconLineSoft: "#616163",
  pageTile: "#343434",
  pageTileEdge: "#414141",
  pageTileLine: "#626262",
} as const satisfies ColorTokens;

export const lightTokens = {
  background: "#FFFFFF",
  foreground: "#17191E",
  fg2: "#5C6068",
  card: "#FFFFFF",
  cardForeground: "#17191E",
  popover: "#FFFFFF",
  popoverForeground: "#17191E",
  primary: "#17191E",
  primaryForeground: "#F1F1EF",
  secondary: "#F4F5F7",
  secondaryForeground: "#17191E",
  chatUser: "#EEF0F3",
  chatUserForeground: "#17191E",
  muted: "#F4F5F7",
  mutedForeground: "#8B9098",
  accent: "#EEF0F3",
  accentForeground: "#17191E",
  destructive: "#D92D20",
  destructiveForeground: "#FFFFFF",
  border: "#E6E8EC",
  input: "#E1E3E8",
  ring: "#6C6C70",
  sidebar: "#F7F8FA",
  sidebarForeground: "#17191E",
  sidebarBorder: "#E6E8EC",
  sidebarAccent: "#ECEEF1",
  sidebarAccentForeground: "#17191E",
  sidebarHover: "#F0F2F5",
  link: "#2563EB",
  faviconPlate: "#FFFFFF",
  success: "#1F8A4C",
  warning: "#A8620F",
  statusWorking: "#2563EB",
  overlay: "rgba(20, 20, 22, 0.45)",
  scrollbar: "#C8C8C4",
  scrollbarHover: "#A8A8A4",
  pageIconSheet: "#E8E8EA",
  pageIconEdge: "#D6D6DA",
  pageIconFold: "#D0D0D4",
  pageIconLine: "#8E8E93",
  pageIconLineSoft: "#A1A1A6",
  pageTile: "#ECECEE",
  pageTileEdge: "#DADADD",
  pageTileLine: "#A1A1A6",
} as const satisfies ColorTokens;

/** Web states extend the shared palette for the PageKit theme. */
export type WebColorTokens = ColorTokens & {
  destructiveFill: string;
  primaryHover: string;
  primaryDisabled: string;
};

export const webDarkTokens = {
  ...darkTokens,
  // Small labels on this fill use white ink, which needs at least 4.5:1 contrast.
  destructiveFill: lightTokens.destructive,
  primaryHover: "#DBDBDB",
  primaryDisabled: "#F5F5F521",
} as const satisfies WebColorTokens;

export const webLightTokens = {
  ...lightTokens,
  destructiveFill: lightTokens.destructive,
  primaryHover: "#363636",
  primaryDisabled: "#1C1C1C26",
} as const satisfies WebColorTokens;

/**
 * The rising bars on the page icon, the same in both themes. The folded icon was measured from
 * the chat chip; the card footer's tile draws them a little brighter.
 */
export const pageIconBars = ["#489D61", "#E7712E", "#BC3B3D", "#3E82F3"] as const;
export const pageTileBars = ["#5AC078", "#E9993A", "#E87031", "#3E82F4"] as const;

/**
 * Bot-built pages: data series and status tones stay in the sandboxed document. The document and
 * the app's print background share the same paper color.
 */
export const pageKitPalette = {
  dark: {
    c1: "#1084FE",
    c2: "#FF9800",
    c3: "#00BCA6",
    c4: "#69D290",
    c5: "#E76265",
    rest: "#084382",
    area: ".24",
    other: "#777777",
    negative: "#FF263C",
    seq1: "#084382",
    seq2: "#0C64C1",
    seq3: "#1084FE",
    seq4: "#459FFE",
    seq5: "#80BEFE",
    success: "#38D591",
    warning: "#FFAF38",
    danger: "#FF5667",
    accent: "#459FFE",
    accentDeep: "#80befe",
    successDeep: "#78e2b4",
    warningDeep: "#ffc878",
    dangerDeep: "#ff8c98",
    div1: "#FF5667",
    div2: "#82131F",
    div3: "#262626",
    div4: "#084382",
    div5: "#459FFE",
    fillStrong: "rgba(119,119,119,.17)",
    cardSurface: "#181818",
    cardShadowNear: "#0006",
    cardShadowFar: "#0000004d",
    controlFill: "#7777772c",
    controlHoverFill: "#77777747",
    buttonFill: "#fafafa",
    buttonHoverFill: "#d5d5d5",
    buttonInk: "#141414",
    optionFill: "#181818",
    checkedFill: "#5a5a5a",
  },
  light: {
    c1: "#1084FE",
    c2: "#FF9800",
    c3: "#00BCA6",
    c4: "#009957",
    c5: "#C21D2E",
    rest: "#80BEFE",
    area: ".16",
    other: "#777777",
    negative: "#FF263C",
    seq1: "#80BEFE",
    seq2: "#459FFE",
    seq3: "#1084FE",
    seq4: "#0C64C1",
    seq5: "#084382",
    // Tone inks are text too, so on white and on their own tint they hold 4.5:1.
    success: "#006B3C",
    warning: "#8A5100",
    danger: "#B01A2A",
    accent: "#0A58AB",
    accentDeep: "#084382",
    successDeep: "#00673a",
    warningDeep: "#824e00",
    dangerDeep: "#82131f",
    div1: "#C21D2E",
    div2: "#FF8C98",
    div3: "#E8E8E8",
    div4: "#80BEFE",
    div5: "#0C64C1",
    fillStrong: "rgba(119,119,119,.11)",
    cardSurface: "#fcfcfc",
    cardShadowNear: "#0000000f",
    cardShadowFar: "#00000012",
    controlFill: "#77777717",
    controlHoverFill: "#77777726",
    buttonFill: "#070707",
    buttonHoverFill: "#2f2f2f",
    buttonInk: "#fcfcfc",
    optionFill: "#fcfcfc",
    checkedFill: "#a5a5a5",
  },
  // The same in both themes: ink on colour, the print paper and shadows.
  shared: {
    onColor: "#fcfcfc",
    onTone: "#121212",
    onDeepTone: "#fff",
    paper: "#fff",
    mask: "#000",
    tipShadow: "rgba(0,0,0,.18)",
    dotShadow: "#00000059",
  },
} as const;

/** Dark palette. Prefer `tokensForAppearance` when theme-aware. */
export const tokens = darkTokens;

export const RADIUS = "0.75rem";

/** Companion artwork colors stay fixed across themes to preserve identity. */
export const GAZE_INK_COLOR = "#18252D";
export const GAZE_BOT_COLORS = [
  "#F5A15D",
  "#62A8EC",
  "#A78BE4",
  "#56C4B7",
  "#E88EB1",
  "#9BA5AE",
  "#EF6E65",
  "#E4C05D",
] as const;

export const botColors = [
  "#3EC5A8",
  "#F5A03C",
  "#6A6BF5",
  "#9B5CF6",
  "#3B82F6",
  "#F2622A",
  "#D9508A",
] as const;

export function isAppearancePreference(
  value: string | null | undefined,
): value is AppearancePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function normalizeAppearancePreference(
  raw: string | null | undefined,
): AppearancePreference {
  return isAppearancePreference(raw) ? raw : "system";
}

export type ResolveAppearancePreferenceOptions = {
  stored?: string | null;
  storage?: Pick<Storage, "getItem"> | null;
};

function getLocalStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function resolveAppearancePreference(
  options: ResolveAppearancePreferenceOptions = {},
): AppearancePreference {
  const stored =
    options.stored !== undefined
      ? options.stored
      : readStoredAppearance(options.storage ?? getLocalStorage());
  return normalizeAppearancePreference(stored);
}

export function persistAppearancePreference(
  preference: AppearancePreference,
  storage: Pick<Storage, "setItem"> | null = getLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(UI_APPEARANCE_STORAGE_KEY, preference);
  } catch {
    // Ignore quota / private-mode failures; in-memory preference still applies.
  }
}

export function resolveAppearance(
  preference: AppearancePreference,
  system: ResolvedAppearance = "dark",
): ResolvedAppearance {
  if (preference === "system") return system;
  return preference;
}

export function tokensForAppearance(appearance: ResolvedAppearance): ColorTokens {
  return appearance === "light" ? lightTokens : darkTokens;
}

function readStoredAppearance(storage: Pick<Storage, "getItem"> | null | undefined): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(UI_APPEARANCE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** `cardForeground` -> `--card-foreground` */
export function cssVariableName(token: keyof WebColorTokens): string {
  return `--${token.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

function renderBlock(selector: string, colorScheme: ResolvedAppearance, palette: WebColorTokens) {
  const lines = (Object.keys(palette) as (keyof WebColorTokens)[]).map(
    (token) => `  ${cssVariableName(token)}: ${palette[token].toLowerCase()};`,
  );
  return `${selector} {\n  color-scheme: ${colorScheme};\n${lines.join("\n")}\n  --radius: ${RADIUS};\n}`;
}

const firstRunShared = {
  demoPagesMark: "linear-gradient(135deg, #9fa4ec, #c9b6f0)",
  demoConnectionCheck: "#ffffff",
} as const;

const firstRunPalettes = {
  dark: {
    stage: "#0e1014",
    background: "#0b0c0e",
    field: "#101114",
    foreground: "#ececee",
    secondaryForegroundMuted: "#a3a6ad",
    mutedForeground: "#74777e",
    placeholder: "#5d6067",
    border: "#262930",
    muted: "#1b1d22",
    track: "#2a2d33",
    secondary: "#1d1f24",
    accent: "#25282e",
    primary: "#f1f1ef",
    primaryForeground: "#0b0c0e",
    success: "#4cc38a",
    warning: "#e9b45a",
    destructive: "#f87171",
    ring: "rgba(255, 255, 255, 0.12)",
    log: "#0f1013",
    demoProduct: "#f0a462",
    demoCoding: "#a9adf0",
    demoTesting: "#8fd0b0",
    firstRunPanelShadow:
      "0 0 0 1px rgba(255, 255, 255, 0.02), 0 40px 80px -40px rgba(0, 0, 0, 0.8)",
    firstRunWindowShadow: "0 28px 56px -32px rgba(0, 0, 0, 0.7)",
    firstRunPrimaryShadow: "none",
  },
  light: {
    stage: "#e9ecf2",
    background: "#ffffff",
    field: "#ffffff",
    foreground: "#17191e",
    secondaryForegroundMuted: "#5c6068",
    mutedForeground: "#8b9098",
    placeholder: "#a7abb2",
    border: "#e1e3e8",
    muted: "#eef0f3",
    track: "#e1e3e8",
    secondary: "#eef0f3",
    accent: "#e6e8ec",
    primary: "#17191e",
    primaryForeground: "#ffffff",
    success: "#1f8a4c",
    warning: "#a8620f",
    destructive: "#d92d20",
    ring: "rgba(23, 25, 30, 0.1)",
    log: "#f7f8fa",
    demoProduct: "#c97a35",
    demoCoding: "#6f74c9",
    demoTesting: "#3f8a66",
    firstRunPanelShadow:
      "0 1px 2px rgba(20, 25, 35, 0.04), 0 32px 64px -32px rgba(20, 25, 35, 0.28)",
    firstRunWindowShadow:
      "0 1px 2px rgba(15, 20, 30, 0.04), 0 28px 56px -32px rgba(20, 25, 35, 0.25)",
    firstRunPrimaryShadow:
      "0 1px 0 rgba(255, 255, 255, 0.14) inset, 0 6px 16px -8px rgba(0, 0, 0, 0.45)",
  },
} as const;

function renderFirstRunTokens(theme: ResolvedAppearance, selector: string) {
  const palette =
    theme === "dark" ? { ...firstRunShared, ...firstRunPalettes.dark } : firstRunPalettes.light;
  const entries = Object.entries(palette).map(([key, value]) => {
    const name = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    const declaration = `  --${name}: ${value};`;
    return declaration.length <= 100 ? declaration : `  --${name}:\n    ${value};`;
  });
  return `${selector} {\n${entries.join("\n")}\n}`;
}

/** The CSS in `tokens.css`. Generated from the TS palette so both stay in sync. */
export function renderTokensCss(): string {
  return `${[
    "/* Generated by `pnpm --filter @rakazo/ui-tokens generate`. Edit src/index.ts instead. */",
    renderBlock(':root,\n[data-theme="dark"]', "dark", webDarkTokens),
    renderBlock('[data-theme="light"]', "light", webLightTokens),
    renderFirstRunTokens("dark", "[data-first-run]"),
    renderFirstRunTokens("light", '[data-theme="light"] [data-first-run]'),
    `:root {\n  --page-print-background: ${pageKitPalette.shared.paper};\n}`,
    `[data-bot-accent] {
  --bot-switch-thumb-on: ${lightTokens.card.toLowerCase()};
  --bot-soft: color-mix(in oklab, var(--bot) 24%, var(--card));
  --bot-ink: color-mix(in oklab, var(--bot-light) 88%, white);
  --bot-ring: color-mix(in oklab, var(--bot) 40%, transparent);
}

[data-theme="light"] [data-bot-accent] {
  --bot-soft: color-mix(in oklab, var(--bot) 14%, var(--card));
  --bot-ink: color-mix(in oklab, var(--bot-dark) 84%, var(--foreground));
  --bot-ring: color-mix(in oklab, var(--bot) 28%, transparent);
}`,
  ].join("\n\n")}\n`;
}
