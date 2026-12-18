const REUSE_MS = 60_000;
const FAILURE_COOLDOWN_MS = 60_000;

/**
 * On failure retain the previous login list for discovery only. Consumers must not
 * display its readings. Nothing schedules a retry. Refresh joins an active read.
 * @template T
 * @param {() => Promise<T[]>} read
 * @param {() => number} [clock]
 */
export function createUsageReader(read, clock = Date.now) {
  /** @typedef {{ available: boolean, checkedAt: number, lastSuccessAt: number | null, nextCheckAt: number, reports: T[] }} Snapshot */
  /** @type {Snapshot | undefined} */
  let last;
  /** @type {Promise<Snapshot> | undefined} */
  let pending;
  let generation = 0;
  let invalidated = false;

  /** @returns {Promise<Snapshot>} */
  function get(refresh = false) {
    // A caller arriving after a spend cannot use the pre-spend request. Queue
    // behind it, sharing one new read with other post-spend callers.
    if (pending) return invalidated ? pending.then(() => get()) : pending;
    if (!refresh && !invalidated && last) {
      const now = clock();
      if (last.checkedAt <= now && now < last.nextCheckAt) return Promise.resolve(last);
    }
    const started = generation;
    invalidated = false;
    const settle = (/** @type {T[] | null} */ reports) => {
      const checkedAt = clock();
      const available = reports !== null;
      last = {
        available,
        checkedAt,
        lastSuccessAt: available ? checkedAt : last?.lastSuccessAt ?? null,
        nextCheckAt: checkedAt + (available ? REUSE_MS : FAILURE_COOLDOWN_MS),
        reports: reports ?? last?.reports ?? [],
      };
      pending = undefined;
      invalidated = started !== generation;
      return last;
    };
    pending = read().then(settle, () => settle(null));
    return pending;
  }

  return {
    get,
    invalidate() {
      generation++;
      invalidated = true;
    },
  };
}
