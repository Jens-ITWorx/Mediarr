import { useCallback, useEffect, useState } from "react";

/**
 * Motion and contrast, chosen per browser, plus the one animation loop of the interface.
 *
 * The loop writes three numbers (`--travel`, `--travel-light`, `--breath`) onto the few elements that
 * registered for it, never onto the root, so a frame restyles those elements only. It exists only
 * while all of this holds: something runs, motion is on, the tab is visible, an element registered.
 */
export type SystemState = "rest" | "running" | "failing";
export type MotionChoice = "on" | "off";
export type ContrastChoice = "normal" | "high";
export const MOTION_CHOICES: readonly MotionChoice[] = ["on", "off"];
export const CONTRAST_CHOICES: readonly ContrastChoice[] = ["normal", "high"];

const MOTION_KEY = "mediarr.motion";
const CONTRAST_KEY = "mediarr.contrast";
const CHANGE_EVENT = "mediarr:ambient";
const TRAVEL_MS = 3600;
const BREATH_MS = 5600;

function stored(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Without a choice of its own, Mediarr follows the system's reduced-motion setting. */
export function readMotion(value = stored(MOTION_KEY), reduced = prefersReducedMotion()): MotionChoice {
  if (value === "on" || value === "off") return value;
  return reduced ? "off" : "on";
}

export function readContrast(value = stored(CONTRAST_KEY)): ContrastChoice {
  return value === "high" ? "high" : "normal";
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The position of the travelling light and the breath at one moment of the loop. */
export function ambientFrame(at: number): { travel: number; light: number; breath: number } {
  const travel = (at % TRAVEL_MS) / TRAVEL_MS;
  return {
    travel,
    light: Math.sin(travel * Math.PI),
    breath: 0.78 + 0.22 * Math.cos(((at % BREATH_MS) / BREATH_MS) * Math.PI * 2),
  };
}

export function loopShouldRun(input: {
  system: SystemState;
  motion: MotionChoice;
  visible: boolean;
  elements: number;
}): boolean {
  return (
    input.system === "running" && input.motion === "on" && input.visible && input.elements > 0
  );
}

const elements = new Set<HTMLElement>();
let system: SystemState = "rest";
let frame = 0;

/** Whether the animation loop exists right now (checked by tests and the render audit). */
export function ambientLoopActive(): boolean {
  return frame !== 0;
}

function clear(element: HTMLElement): void {
  for (const name of ["--travel", "--travel-light", "--breath"]) element.style.removeProperty(name);
}

function tick(at: number): void {
  const { travel, light, breath } = ambientFrame(at);
  for (const element of elements) {
    element.style.setProperty("--travel", travel.toFixed(4));
    element.style.setProperty("--travel-light", light.toFixed(3));
    element.style.setProperty("--breath", breath.toFixed(3));
  }
  frame = requestAnimationFrame(tick);
}

function updateLoop(): void {
  if (typeof document === "undefined") return;
  const run = loopShouldRun({
    system,
    motion: readMotion(),
    visible: document.visibilityState !== "hidden",
    elements: elements.size,
  });
  if (run && frame === 0) frame = requestAnimationFrame(tick);
  if (!run && frame !== 0) {
    cancelAnimationFrame(frame);
    frame = 0;
    for (const element of elements) clear(element);
  }
}

/** The state of the system colours the room and decides whether there is anything to animate. */
export function setSystemState(next: SystemState): void {
  system = next;
  if (typeof document === "undefined") return;
  document.documentElement.dataset.system = next;
  updateLoop();
}

function applyChoices(): void {
  const root = document.documentElement;
  root.dataset.motion = readMotion();
  root.dataset.contrast = readContrast();
  updateLoop();
}

/** Called once before the first paint. */
export function startAmbient(): void {
  if (typeof document === "undefined") return;
  applyChoices();
  document.addEventListener("visibilitychange", updateLoop);
  if (typeof matchMedia === "function")
    matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => {
      applyChoices();
      window.dispatchEvent(new Event(CHANGE_EVENT));
    });
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts until the page reloads */
  }
}

function useChoice<T extends string>(key: string, read: () => T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(read);
  useEffect(() => {
    const follow = () => setValue(read());
    window.addEventListener(CHANGE_EVENT, follow);
    return () => window.removeEventListener(CHANGE_EVENT, follow);
  }, [read]);
  const choose = useCallback(
    (next: T) => {
      store(key, next);
      applyChoices();
      window.dispatchEvent(new Event(CHANGE_EVENT));
    },
    [key]
  );
  return [value, choose];
}

const currentMotion = () => readMotion();
const currentContrast = () => readContrast();
export const useMotion = () => useChoice<MotionChoice>(MOTION_KEY, currentMotion);
export const useContrast = () => useChoice<ContrastChoice>(CONTRAST_KEY, currentContrast);

/** A ref for an element the loop animates (the room light, a travelling light, a live dot). */
export function useAmbientElement(): (element: HTMLElement | null) => (() => void) | undefined {
  return useCallback((element: HTMLElement | null) => {
    if (!element) return undefined;
    elements.add(element);
    updateLoop();
    return () => {
      elements.delete(element);
      clear(element);
      updateLoop();
    };
  }, []);
}
