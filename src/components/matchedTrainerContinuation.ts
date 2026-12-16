/** Reads current page activity at the point Trainer-only matched work would begin. */
export function isTrainerActiveForMatchedContinuation(isActive: () => boolean): boolean {
  return isActive();
}
