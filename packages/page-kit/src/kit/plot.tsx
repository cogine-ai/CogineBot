import type { PlotParts, PlotSpec } from "@rakazo/core/plot";
import { buildPlotParts } from "@rakazo/core/plot";
import { useLayoutEffect, useRef, useState } from "react";
import { useWords } from "./labels.js";

export type PlotProps = { spec: PlotSpec; data?: unknown[] };

/** Plot may label every category even on a phone. Keep every mark and its touch target. */
function spaceAxisLabels(svg: Element) {
  for (const axis of svg.querySelectorAll('[aria-label="x-axis tick label"]')) {
    const labels = Array.from(axis.querySelectorAll("text"), (label) => ({
      label,
      box: label.getBoundingClientRect(),
    })).sort((a, b) => a.box.left - b.box.left);
    let right = -Infinity;
    for (const { label, box } of labels) {
      if (!box.width) continue;
      if (box.left < right + 4) label.style.opacity = "0";
      else right = box.right;
    }
  }
}

/** Keep the chart responsive inside narrow viewers without scaling down its labels. */
export function Plot({ spec, data, viewer }: PlotProps & { viewer?: { errorTitle: string } }) {
  const host = useRef<HTMLDivElement>(null);
  const [legend, setLegend] = useState<PlotParts["swatches"] | null>([]);
  const words = useWords();
  const fit = !!viewer;
  useLayoutEffect(() => {
    const node = host.current!;
    let previousWidth = -1;
    let previousHeight: number | undefined;
    const render = () => {
      const box = node.getBoundingClientRect();
      const width = Math.max(1, Math.floor(box.width));
      const height = fit ? Math.max(120, Math.floor(box.height)) : undefined;
      if (width === previousWidth && height === previousHeight) return;
      previousWidth = width;
      previousHeight = height;
      try {
        const parts = buildPlotParts(spec, data, node.ownerDocument, {
          width,
          height,
          interactive: true,
        });
        node.replaceChildren(parts.plotted);
        if (fit) spaceAxisLabels(parts.svg);
        setLegend(parts.swatches);
      } catch {
        node.replaceChildren();
        setLegend(null);
      }
    };
    render();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(render);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [spec, data, fit]);
  return (
    <div
      className="rk-plot"
      style={fit ? { display: "flex", flexDirection: "column", height: "100vh" } : undefined}
    >
      {legend?.length ? (
        <ul
          className="rk-legend-list"
          style={fit ? { maxHeight: "35%", overflowY: "auto" } : undefined}
        >
          {legend.map(({ label, color }) => (
            <li key={label}>
              <span className="rk-legend-dot" style={{ backgroundColor: color }} />
              {label}
            </li>
          ))}
        </ul>
      ) : null}
      {!legend && <p className="rk-text">{viewer?.errorTitle ?? words.t("noDataToChart")}</p>}
      <div ref={host} style={fit ? { flex: 1, minHeight: 120 } : undefined} />
    </div>
  );
}
