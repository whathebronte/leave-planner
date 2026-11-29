import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAnalytics, track, trackOnce } from './analytics';

interface Counter {
  count: ReturnType<typeof vi.fn>;
}
const win = window as unknown as { goatcounter?: Counter | { count?: unknown } };

describe('analytics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetAnalytics();
    delete win.goatcounter;
  });
  afterEach(() => {
    resetAnalytics();
    delete win.goatcounter;
    vi.useRealTimers();
  });

  it('counts an event by its name, with nothing else attached', () => {
    const count = vi.fn();
    win.goatcounter = { count };
    track('planner-export-calendar');
    expect(count).toHaveBeenCalledOnce();
    expect(count).toHaveBeenCalledWith({ event: true, path: 'planner-export-calendar' });
  });

  it('counts a once-only event just once per visit', () => {
    const count = vi.fn();
    win.goatcounter = { count };
    trackOnce('planner-first-booking');
    trackOnce('planner-first-booking');
    trackOnce('planner-sign-in');
    expect(count.mock.calls.map((c) => c[0].path)).toEqual([
      'planner-first-booking',
      'planner-sign-in',
    ]);
  });

  it('waits for the counting script to load, then sends what was waiting', () => {
    track('planner-share-link');
    vi.advanceTimersByTime(1200);
    const count = vi.fn();
    win.goatcounter = { count };
    vi.advanceTimersByTime(600);
    expect(count).toHaveBeenCalledWith({ event: true, path: 'planner-share-link' });
  });

  it('gives up quietly if the script never loads (for example, a content blocker)', () => {
    expect(() => {
      track('planner-new');
      vi.advanceTimersByTime(20000);
    }).not.toThrow();
  });

  it('never lets a counting error reach the game', () => {
    win.goatcounter = {
      count: vi.fn(() => {
        throw new Error('boom');
      }),
    };
    expect(() => track('planner-new')).not.toThrow();
  });
});
