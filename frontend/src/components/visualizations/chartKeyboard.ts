import * as d3 from "d3";
import type { CardPerson } from "./chartCard";
import { formatLifespan } from "./chartCard";
import { displayName } from "../../types";

/** Something on a chart that can be clicked, and so must work from the keyboard. */
export interface ChartControl {
  el: SVGGElement;
  /** Position on screen axes, to find the next control in a direction. */
  x: number;
  y: number;
  label: string;
  /** Identifies the same control after a redraw. */
  key: string;
  /** Absent when it can be read but not activated (an unknown person). */
  activate?: () => void;
}

/** Announces a card as its name and dates. */
export function cardLabel(p: CardPerson): string {
  return [displayName(p), formatLifespan(p)].filter(Boolean).join(", ");
}

// Activating a card redraws the chart, often after unmounting it while new data
// loads, which drops focus. Remembered here so the next draw can restore it.
let focusAfterRedraw: string | null = null;

type Direction = [dx: -1 | 0 | 1, dy: -1 | 0 | 1];
const DIRECTIONS: Record<string, Direction> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The nearest control in a direction, strongly preferring ones straight ahead. */
export function nextControl<T extends { x: number; y: number }>(
  from: T,
  all: T[],
  [dx, dy]: Direction
): T | null {
  let best: T | null = null;
  let bestCost = Infinity;
  for (const c of all) {
    const ahead = (c.x - from.x) * dx + (c.y - from.y) * dy;
    if (ahead <= 1) continue;
    const aside = Math.abs((c.x - from.x) * dy) + Math.abs((c.y - from.y) * dx);
    const cost = ahead + aside * 3;
    if (cost < bestCost) {
      best = c;
      bestCost = cost;
    }
  }
  return best;
}

/**
 * Make a drawn chart usable from the keyboard. The chart is ONE tab stop:
 * arrow keys move between controls, Enter or Space activates, Home returns to
 * the root person, where it also starts. Moving to a card that is off screen pans to it.
 */
export function setupChartKeyboard(
  svgEl: SVGSVGElement,
  zoom: d3.ZoomBehavior<SVGSVGElement, unknown>,
  controls: ChartControl[],
  rootKey: string
): void {
  if (controls.length === 0) return;
  // Cards are drawn in layout order, which need not start at the root.
  const home = controls.find((c) => c.key === rootKey) ?? controls[0];
  svgEl.setAttribute("role", "group");
  svgEl.setAttribute("aria-label", "Family chart. Use the arrow keys to move between people.");

  let current = controls.find((c) => c.key === focusAfterRedraw) ?? home;
  const moveTo = (next: ChartControl) => {
    current.el.setAttribute("tabindex", "-1");
    current = next;
    current.el.setAttribute("tabindex", "0");
    const view = svgEl.getBoundingClientRect();
    const card = current.el.getBoundingClientRect();
    const visible =
      card.left >= view.left &&
      card.right <= view.right &&
      card.top >= view.top &&
      card.bottom <= view.bottom;
    if (!visible) d3.select(svgEl).call(zoom.translateTo, current.x, current.y);
    current.el.focus({ preventScroll: true });
  };

  for (const control of controls) {
    const { el, activate } = control;
    el.classList.add("chart-control");
    el.setAttribute("tabindex", control === current ? "0" : "-1");
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", control.label);
    el.setAttribute("data-control", control.key);
    if (!activate) el.setAttribute("aria-disabled", "true");
    el.addEventListener("keydown", (event) => {
      event.stopPropagation(); // a "+" sits inside its card
      const direction = DIRECTIONS[event.key];
      if (direction) {
        event.preventDefault();
        const next = nextControl(control, controls, direction);
        if (next) moveTo(next);
      } else if (event.key === "Home") {
        event.preventDefault();
        moveTo(home);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        focusAfterRedraw = control.key;
        activate?.();
      }
    });
  }

  if (focusAfterRedraw !== null) {
    const nothingFocused =
      !document.activeElement || document.activeElement === document.body;
    if (nothingFocused && current.key === focusAfterRedraw) moveTo(current);
    focusAfterRedraw = null;
  }
}

/** Call before clearing a chart for a redraw: keeps the place of whoever is
 * using it from the keyboard. */
export function rememberChartFocus(svgEl: SVGSVGElement): void {
  const focused = document.activeElement;
  if (focused && svgEl.contains(focused)) {
    focusAfterRedraw ??= focused.getAttribute("data-control");
  }
}
