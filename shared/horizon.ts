/** Prediction horizon shared by the whole application: any whole number of minutes up to 24 h. */
export const MIN_HORIZON_MIN = 1;
export const MAX_HORIZON_MIN = 1440;

export const clampHorizon = (minutes: number): number =>
  Math.min(MAX_HORIZON_MIN, Math.max(MIN_HORIZON_MIN, Math.round(minutes)));

/** The failure risk is learnt per whole hour. */
export const failureHorizonH = (minutes: number): number => Math.max(1, Math.round(minutes / 60));

export function formatHorizon(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${String(rest).padStart(2, '0')}`;
}
