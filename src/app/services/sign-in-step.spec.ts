import { describe, expect, it } from 'vitest';
import { accessFor, nextSignInStep } from './planner-store.service';

const base = { savedId: null, openId: 'planner-1', openPlanner: { ownerUid: null }, uid: 'me' };

describe('after a Google sign-in', () => {
  it('asks before saving an older planner to the account, never claims it silently', () => {
    expect(nextSignInStep(base)).toBe('ask');
    expect(nextSignInStep({ ...base, savedId: 'planner-1' })).toBe('ask');
  });

  it('asks even if the account has another planner, so bookings never seem to vanish', () => {
    expect(nextSignInStep({ ...base, savedId: 'planner-2' })).toBe('ask');
  });

  it('opens the planner the account already has', () => {
    const openPlanner = { ownerUid: 'you' };
    expect(nextSignInStep({ ...base, savedId: 'planner-2', openPlanner })).toBe('open-saved');
    expect(nextSignInStep({ ...base, savedId: 'planner-2', openPlanner: null })).toBe('open-saved');
  });

  it('starts a new planner only when no link was opened', () => {
    expect(nextSignInStep({ ...base, openId: null, openPlanner: null })).toBe('create');
    expect(nextSignInStep({ ...base, openPlanner: null })).toBe('stay');
  });

  it('knows whose planner is open', () => {
    expect(nextSignInStep({ ...base, openPlanner: { ownerUid: 'me' } })).toBe('already-mine');
    expect(nextSignInStep({ ...base, openPlanner: { ownerUid: 'you' } })).toBe('stay');
  });
});

describe('who can edit', () => {
  it('only the Google account that owns the planner', () => {
    expect(accessFor({ ownerUid: 'me' }, 'me')).toBe('owner');
    expect(accessFor({ ownerUid: 'you' }, 'me')).toBe('viewer');
    expect(accessFor({ ownerUid: 'you' }, null)).toBe('viewer');
  });

  it('nobody, on an older planner without an owner', () => {
    expect(accessFor({ ownerUid: null }, 'me')).toBe('unclaimed');
    expect(accessFor({ ownerUid: null }, null)).toBe('unclaimed');
  });
});
