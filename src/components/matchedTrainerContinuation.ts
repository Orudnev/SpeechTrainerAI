/** Runs the shared matched operation to completion before gating Trainer-only work. */
export async function runMatchedTrainerContinuation<T>(
  execute: () => Promise<T> | undefined,
  isCommitted: (result: T) => boolean,
  isTrainerActive: () => boolean,
  continuation: (result: T) => void | Promise<void>,
): Promise<T | undefined> {
  const result = await execute();
  if (result !== undefined && isCommitted(result) && isTrainerActive()) {
    await continuation(result);
  }
  return result;
}
