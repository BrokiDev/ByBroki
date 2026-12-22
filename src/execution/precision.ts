/** Number of decimals implied by a step/tick size (e.g. 0.001 -> 3, 1 -> 0, 1e-7 -> 7). */
export function decimalsOf(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  return (s.split('.')[1] ?? '').length;
}

export function roundToStep(value: number, step: number): string {
  if (step <= 0) return value.toString();
  return (Math.round(value / step) * step).toFixed(decimalsOf(step));
}

export function floorToStep(value: number, step: number): string {
  if (step <= 0) return value.toString();
  // Epsilon guards against 0.3 / 0.1 = 2.9999999 style float errors.
  return (Math.floor(value / step + 1e-9) * step).toFixed(decimalsOf(step));
}

export function ceilToStep(value: number, step: number): string {
  if (step <= 0) return value.toString();
  return (Math.ceil(value / step - 1e-9) * step).toFixed(decimalsOf(step));
}
