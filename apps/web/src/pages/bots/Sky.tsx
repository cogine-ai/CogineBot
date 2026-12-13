import { botColors, GAZE_BOT_COLORS, GAZE_INK_COLOR } from "@rakazo/ui-tokens";
import { memo } from "react";

// Use the shared illustration palette for both the sky and the desk ornaments.
export const skyPalette = {
  "--wb-ink": `color-mix(in srgb, ${GAZE_INK_COLOR} 72%, ${botColors[2]})`,
  "--wb-blue": botColors[4],
  "--wb-day": GAZE_BOT_COLORS[1],
  "--wb-iris": botColors[2],
  "--wb-mint": botColors[0],
  "--wb-orange": botColors[1],
  "--wb-pink": GAZE_BOT_COLORS[4],
  "--wb-lavender": GAZE_BOT_COLORS[2],
  "--wb-coral": GAZE_BOT_COLORS[6],
  "--wb-lemon": `oklch(from ${GAZE_BOT_COLORS[7]} .91 .155 h)`,
  "--wb-sun": GAZE_BOT_COLORS[7],
} as const;

const stars = [
  [110, 142, 1],
  [46, 269, 0.6],
  [402, 82, 0.72],
  [490, 219, 0.94],
  [545, 260, 0.48],
  [819, 36, 0.82],
  [937, 177, 0.76],
  [1227, 81, 0.7],
  [1370, 61, 0.5],
  [836, 553, 0.82],
  [512, 594, 1.2],
  [535, 574, 0.5],
  [946, 487, 0.8],
  [1373, 359, 0.8],
  [96, 540, 0.86],
  [1291, 634, 0.75],
  [1209, 286, 0.7],
  [300, 38, 0.5],
  [686, 330, 0.8],
] as const;
const clouds = [
  [-3, 173, 1.17, 0.87],
  [477, 297, 0.49, 0.66],
  [890, 62, 0.56, 0.61],
  [1414, 264, 1.15, 0.92],
  [68, 615, 1.13, 0.87],
  [1301, 586, 0.56, 0.55],
  [837, 676, 0.65, 0.52],
  [282, 519, 0.42, 0.4],
  [-5, 709, 1.86, 0.95],
  [1418, 720, 2.05, 0.97],
] as const;
export const Sky = memo(function Sky() {
  return (
    <svg className="wb-sky" aria-hidden="true" viewBox="0 0 1400 780" preserveAspectRatio="none">
      <defs>
        <linearGradient id="wb-mist" x2="0" y2="1">
          <stop stopColor="var(--wb-puff)" />
          <stop offset=".54" stopColor="var(--wb-puff)" />
          <stop offset="1" stopColor="var(--wb-shade)" />
        </linearGradient>
        <linearGradient id="wb-sunlight" x2=".28" y2="1">
          <stop stopColor="var(--wb-lemon)" />
          <stop offset="1" stopColor="var(--wb-sun)" />
        </linearGradient>
        <linearGradient id="wb-gloss" x2=".15" y2="1">
          <stop stopColor="var(--wb-white)" stopOpacity=".4" />
          <stop offset=".34" stopColor="var(--wb-white)" stopOpacity="0" />
          <stop offset=".8" stopColor="var(--wb-ink)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--wb-ink)" stopOpacity=".16" />
        </linearGradient>
        <g id="wb-sol">
          <g fill="none" stroke="var(--wb-lemon)" strokeLinecap="round" strokeWidth="6">
            <path d="M0 -43v-9M0 43v9M43 0h9M-43 0h-9M30 -30l7 -7M-30 30l-7 7M30 30l7 7M-30 -30l-7 -7" />
          </g>
          <circle r="35" fill="url(#wb-sunlight)" stroke="var(--wb-lemon)" strokeWidth="3" />
          <path
            d="M-26 -11Q-23 -22 -10 -26"
            fill="none"
            stroke="var(--wb-white)"
            strokeWidth="5"
            opacity=".55"
            strokeLinecap="round"
          />
          <path
            d="M-16 0q4 -8 8 0M8 0q4 -8 8 0M-5 5q5 6 10 0"
            stroke="var(--wb-ink)"
            strokeWidth="3"
            strokeLinecap="round"
            fill="none"
          />
          <g fill="var(--wb-coral)" opacity=".73">
            <ellipse cx="-20" cy="6" rx="5" ry="3" />
            <ellipse cx="20" cy="6" rx="5" ry="3" />
          </g>
        </g>
        <g id="wb-saturn" transform="rotate(-22)">
          <ellipse rx="72" ry="14" stroke="var(--wb-pink)" strokeWidth="6" fill="none" />
          <circle r="37" fill="url(#wb-sunlight)" />
          <path
            fill="var(--wb-coral)"
            opacity=".43"
            d="M-34 -12Q2 -2 35 -11L37 2Q-2 15 -37 2ZM-25 26Q-1 32 29 21Q4 47 -25 26"
          />
          <path
            d="M-72 0A72 14 0 0 0 72 0"
            fill="none"
            stroke="var(--wb-white)"
            strokeWidth="6"
            strokeLinecap="round"
          />
          <circle cx="-54" cy="11" r="6" fill="var(--wb-pink)" />
        </g>
        <radialGradient id="wb-glow">
          <stop stopColor="var(--wb-white)" stopOpacity=".36" />
          <stop offset="1" stopColor="var(--wb-white)" stopOpacity="0" />
        </radialGradient>
        <path
          id="wb-spark"
          d="M0 -12Q1 -1 9 0Q1 1 0 12Q-1 1 -9 0Q-1 -1 0 -12Z"
          fill="var(--wb-star)"
        />
        <path
          id="wb-cloud"
          d="M-128 14C-136 7 -128 -4 -103 -5Q-93 -37 -64 -26C-53 -86 25 -90 41 -38Q73 -55 91 -18C119 -20 139 5 126 13C106 25 -107 28 -128 14Z"
          fill="url(#wb-mist)"
        />
        <g id="wb-cup" stroke="var(--wb-ink)" strokeWidth="2.3" strokeLinejoin="round">
          <path d="M8 -21q21 -3 3 14h-6" fill="none" stroke="var(--wb-white)" strokeWidth="4" />
          <path d="M-14 -24h28l-3 18q-1 5 -11 5t-11 -5z" fill="var(--wb-white)" />
          <ellipse cy="-24" rx="14" ry="4" fill="var(--wb-ink)" stroke="var(--wb-white)" />
          <path
            fill="var(--wb-coral)"
            stroke="none"
            d="M0 -15q-8 -7 -6 1q1 3 6 6q6 -4 6 -6q1 -8 -6 -1"
          />
          <path
            className="wb-smoke"
            d="M-4 -30c7 -8 -7 -8 0 -16M4 -30c7 -8 -6 -8 1 -15"
            stroke="var(--wb-white)"
            fill="none"
            strokeLinecap="round"
          />
        </g>
        <g id="wb-plant" stroke="var(--wb-ink)" strokeWidth="2" strokeLinejoin="round">
          <path
            d="M1 -18Q-15 -32 -6 -63Q9 -56 1 -18M3 -24Q5 -57 29 -53Q27 -31 3 -24M-4 -24Q-29 -27 -28 -46Q-6 -46 -4 -24"
            fill="var(--wb-mint)"
          />
          <path d="M-1 -22L-4 -48M4 -22l14 -22M-2 -21l-16 -17" fill="none" />
          <path d="M-17 -25h34l-5 23h-24Z" fill="var(--wb-orange)" />
          <path d="M-19 -28h38v7h-38Z" fill="var(--wb-lemon)" />
        </g>
        <g id="wb-books" stroke="var(--wb-ink)" strokeWidth="2" strokeLinejoin="round">
          <rect x="-27" y="-12" width="51" height="11" rx="3" fill="var(--wb-mint)" />
          <rect x="-23" y="-22" width="53" height="10" rx="3" fill="var(--wb-pink)" />
          <rect x="-29" y="-32" width="50" height="10" rx="3" fill="var(--wb-lemon)" />
          <path d="M-20 -6h34M-23 -27H5" opacity=".36" />
        </g>
        <g id="wb-penpot" stroke="var(--wb-ink)" strokeWidth="2.2" fill="var(--wb-orange)">
          <path d="M-6 -22l-12 -30 4 -4 5 3 9 30M1 -21l3 -39 6 1 -3 38M6 -22l13 -26 6 3 -12 26" />
          <path d="M-17 -29h34l-4 27h-26Z" fill="var(--wb-lavender)" />
          <path d="M-9 -22v12m8 -12v12m8 -12v12" opacity=".4" />
        </g>
        <g id="wb-lamp" stroke="var(--wb-ink)" strokeWidth="3.5" strokeLinejoin="round">
          <path d="M-8 -2l26 -32 -26 -21" fill="none" />
          <circle cx="18" cy="-34" r="5" fill="var(--wb-soft)" />
          <path d="M-27 -2a19 8 0 0 1 38 0Z" fill="var(--wb-soft)" />
          <g transform="translate(-12 -54) rotate(33)">
            <circle cy="14" r="7" fill="var(--wb-white)" strokeWidth="1" />
            <path d="M-19 12L-9 -8Q0 -13 9 -8L19 12Z" fill="var(--wb-lemon)" strokeWidth="2" />
            <path
              d="M-16 17l-12 30h54l-10 -30"
              fill="var(--wb-lemon)"
              stroke="none"
              opacity=".14"
            />
          </g>
        </g>
      </defs>
      {stars.map(([x, y, s]) => (
        <use
          key={x}
          href="#wb-spark"
          className="wb-star"
          transform={`translate(${x} ${y}) scale(${s})`}
          style={{ animationDelay: `-${x % 6}s` }}
        />
      ))}
      {clouds.map(([x, y, s, o]) => (
        <g
          key={x}
          className="wb-puff"
          style={{ animationDelay: `-${Math.abs(x % 11)}s` }}
          opacity={o}
        >
          <use href="#wb-cloud" transform={`translate(${x} ${y}) scale(${s})`} />
        </g>
      ))}
      <g transform="translate(1318 62)">
        <ellipse rx="122" ry="65" fill="url(#wb-glow)" />
        <use href="#wb-sol" className="wb-day" />
        <use href="#wb-saturn" transform="scale(.88)" className="wb-night" />
      </g>
      <g
        transform="translate(52 28) scale(.9) rotate(-8)"
        strokeLinejoin="round"
        strokeWidth="2"
        strokeLinecap="round"
      >
        <path
          d="M-131 50Q-77 64 -14 34"
          strokeDasharray="7 8"
          stroke="var(--wb-white)"
          fill="none"
        />
        <path
          d="M-3 9L66 -4L25 40L16 25L6 37L8 20Z"
          fill="var(--wb-white)"
          stroke="var(--wb-ink)"
        />
        <path d="M8 20L66 -4L16 25L6 37Z" fill="var(--wb-day)" stroke="var(--wb-ink)" />
        <path d="M-18 16l-24 3M-16 8h-11" stroke="var(--wb-white)" />
      </g>
      {[0, 1].map((row) => (
        <path
          key={row}
          d={`M-290 ${775 + row * 36}${"q31 -59 73 -38c18 -118 136 -118 152 25q38 -12 55 13".repeat(8)}v200h-2300Z`}
          transform={`translate(${100 * row} 0)`}
          fill="url(#wb-mist)"
          opacity={row ? 0.94 : 0.74}
        />
      ))}
    </svg>
  );
});
