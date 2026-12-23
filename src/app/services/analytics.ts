/**
 * Anonymous event counts (GoatCounter), for questions like "how many people export their leave?".
 *
 * Privacy by design: only the fixed names below can ever be counted. There is no way to pass
 * free text, so no dates, leave totals, planner links or anything else typed can end up here.
 */
export type EventName =
  | 'planner-first-booking'
  | 'planner-sign-in'
  | 'planner-share-link'
  | 'planner-share-stop'
  | 'planner-new'
  | 'planner-open-other'
  | 'planner-export-calendar'
  | 'planner-backup-download'
  | 'planner-backup-restore';

interface GoatCounter {
  count: (options: { event: true; path: string; title?: string }) => void;
}

const WAIT_MS = 500;
const GIVE_UP_AFTER_MS = 15000;

const pending: EventName[] = [];
const counted = new Set<EventName>();
let timer: ReturnType<typeof setInterval> | undefined;

function counter(): GoatCounter | undefined {
  const found = (window as unknown as { goatcounter?: Partial<GoatCounter> }).goatcounter;
  return typeof found?.count === 'function' ? (found as GoatCounter) : undefined;
}

/** Counts one event. If the counting script has not finished loading yet, it waits briefly. */
export function track(name: EventName): void {
  if (typeof window === 'undefined') return;
  const goat = counter();
  if (goat) {
    try {
      goat.count({ event: true, path: name });
    } catch {
      // Counting must never get in the way of the planner.
    }
    return;
  }
  pending.push(name);
  if (timer) return;
  const startedAt = Date.now();
  timer = setInterval(() => {
    const ready = counter();
    if (ready || Date.now() - startedAt > GIVE_UP_AFTER_MS) {
      clearInterval(timer);
      timer = undefined;
      const waiting = pending.splice(0);
      if (ready) waiting.forEach((n) => track(n));
    }
  }, WAIT_MS);
}

/** Counts an event only the first time it happens in this visit. */
export function trackOnce(name: EventName): void {
  if (counted.has(name)) return;
  counted.add(name);
  track(name);
}

/** For tests: forget everything counted so far. */
export function resetAnalytics(): void {
  pending.length = 0;
  counted.clear();
  if (timer) clearInterval(timer);
  timer = undefined;
}
