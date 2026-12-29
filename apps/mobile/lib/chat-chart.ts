import type { MessageBlock } from "@rakazo/contracts";

export type ChartBlock = Extract<MessageBlock, { kind: "chart" }>;

export function chartTitle(block: ChartBlock) {
  const title = block.spec?.title;
  if (typeof title === "string" && title.trim()) return title.trim();
  return typeof block.name === "string" ? block.name.trim() : "";
}

/** Only the fixed runtime is executable. Keep the chart in an inert JSON element inside PageFrame. */
export function chartDocument(
  runtime: string,
  { spec, data }: ChartBlock,
  theme: "light" | "dark",
  lang: string,
  errorTitle: string,
) {
  const payload = JSON.stringify({ spec, data, theme, lang, errorTitle }).replaceAll(
    "<",
    "\\u003c",
  );
  return [
    '<!DOCTYPE html><html data-touch><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<script>${runtime}</script>`,
    `<style>
      html,body{background:transparent}
      #root{overflow-wrap:anywhere}
      .rk-plot a{pointer-events:none}
      .rk-plot svg{font-size:11px}
      @media (min-height:300px){.rk-plot svg{font-size:13px}.rk-legend-list{font-size:14px}}
      #root[data-error],.rk-plot>.rk-text{position:absolute;inset:0;display:grid;place-items:center;text-align:center}
    </style>`,
    '</head><body><div id="root"></div>',
    `<script type="application/json" id="chart">${payload}</script>`,
    `<script>
      const chart = JSON.parse(document.getElementById("chart").textContent);
      document.documentElement.dataset.theme = chart.theme;
      try {
        window.RakazoPage.mountChart(chart);
      } catch {
        const root = document.getElementById("root");
        root.dataset.error = "";
        root.textContent = chart.errorTitle;
      }
    </script></body></html>`,
  ].join("");
}
