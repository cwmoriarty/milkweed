/**
 * Shared service-worker serialization lock for Monarch financial mutations
 * (Apply, Undo, and background Auto-Sync) so concurrent tabs or alarms can
 * never double-split or overwrite each other's undo snapshots.
 */

let mutationChain = Promise.resolve();
let activeMutations = 0;

export function withMonarchMutationLock(task) {
  const run = async () => {
    activeMutations += 1;
    try {
      return await task();
    } finally {
      activeMutations = Math.max(0, activeMutations - 1);
    }
  };
  const next = mutationChain.then(run, run);
  mutationChain = next.catch(() => {});
  return next;
}

export function isMonarchMutationActive() {
  return activeMutations > 0;
}

export async function waitForIdleMonarchMutations() {
  try {
    await mutationChain;
  } catch (_) {
    // Previous mutation failed; queue is now idle.
  }
}
