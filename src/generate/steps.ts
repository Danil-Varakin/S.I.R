import { setImmediate as nextTurn } from 'node:timers/promises';

const SLICE = 1024;

export function matchBudget(signal: AbortSignal | undefined): (() => boolean) | undefined {
  if (signal === undefined) return undefined;
  let left = SLICE;
  return () => {
    if (--left > 0) return false;
    left = SLICE;
    return true;
  };
}

export async function runSteps<T>(steps: Iterator<void, T, void>, signal: AbortSignal | undefined): Promise<T> {
  try {
    for (;;) {
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done === true) return step.value;
      await nextTurn();
    }
  } catch (e) {
    steps.return?.();
    throw e;
  }
}
