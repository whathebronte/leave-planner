import { describe, expect, it } from 'vitest';
import { nextSignInStep } from './planner-store.service';

const base = { savedId: null, openId: 'planner-1', openPlanner: { ownerUid: null }, uid: 'me' };

describe('after a Google sign-in', () => {
  it('asks before saving a shared planner to the account, never claims it silently', () => {
    expect(nextSignInStep(base)).toBe('ask');
    expect(nextSignInStep({ ...base, savedId: 'planner-1' })).toBe('ask');
  });

  it('opens the planner the account already has', () => {
    expect(nextSignInStep({ ...base, savedId: 'planner-2' })).toBe('open-saved');
    expect(nextSignInStep({ ...base, savedId: 'planner-2', openPlanner: null })).toBe('open-saved');
  });

  it('starts a new planner when none could be opened', () => {
    expect(nextSignInStep({ ...base, openPlanner: null })).toBe('create');
    expect(nextSignInStep({ ...base, openId: null, openPlanner: null })).toBe('create');
  });

  it('knows whose planner is open', () => {
    expect(nextSignInStep({ ...base, openPlanner: { ownerUid: 'me' } })).toBe('already-mine');
    expect(nextSignInStep({ ...base, openPlanner: { ownerUid: 'you' } })).toBe('someone-elses');
  });
});
