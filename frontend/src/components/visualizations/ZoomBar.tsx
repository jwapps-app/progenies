import type { RefObject } from "react";
import type { ChartZoom } from "./chartCard";

/** D3 updates the output directly so panning does not re-render the chart. */
export default function ZoomBar({ controls, percent }: {
  controls: RefObject<ChartZoom>;
  percent: RefObject<HTMLOutputElement>;
}) {
  return (
    <div role="group" aria-label="Chart zoom" className="zoom-bar">
      <button aria-label="Zoom out" onClick={() => controls.current?.scaleBy(0.8)}>−</button>
      <output aria-live="off" ref={percent} />
      <button aria-label="Zoom in" onClick={() => controls.current?.scaleBy(1.25)}>+</button>
      <button aria-label="Fit chart to view" title="Fit chart to view" onClick={() => controls.current?.fitToView()}>Fit</button>
    </div>
  );
}
