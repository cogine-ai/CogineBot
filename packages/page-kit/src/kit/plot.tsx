import type { PlotParts, PlotSpec } from "@rakazo/core/plot";
import { buildPlotParts } from "@rakazo/core/plot";
import { useLayoutEffect, useRef, useState } from "react";
import { useWords } from "./labels.js";

/** Keep the chart responsive inside narrow viewers without scaling down its labels. */
export function Plot({ spec, data }: { spec: PlotSpec; data?: unknown[] }) {
  const host = useRef<HTMLDivElement>(null);
  const [legend, setLegend] = useState<PlotParts["swatches"] | null>([]);
  const words = useWords();
  useLayoutEffect(() => {
    const node = host.current!;
    let previous = -1;
    const render = () => {
      const width = Math.max(1, Math.floor(node.getBoundingClientRect().width));
      if (width === previous) return;
      previous = width;
      try {
        const parts = buildPlotParts(spec, data, node.ownerDocument, { width, interactive: true });
        node.replaceChildren(parts.plotted);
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
  }, [spec, data]);
  return (
    <div className="rk-plot">
      {typeof spec?.title === "string" && <strong>{spec.title}</strong>}
      {legend?.length ? (
        <ul className="rk-legend-list">
          {legend.map(({ label, color }) => (
            <li key={label}>
              <span className="rk-legend-dot" style={{ backgroundColor: color }} />
              {label}
            </li>
          ))}
        </ul>
      ) : null}
      <div ref={host} />
      {!legend && <p className="rk-text">{words.t("noDataToChart")}</p>}
    </div>
  );
}
