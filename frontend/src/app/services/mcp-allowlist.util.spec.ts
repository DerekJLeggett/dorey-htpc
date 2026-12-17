import { describe, expect, it } from 'vitest';

import { missingBuiltinTools } from './mcp-allowlist.util';

const fresh = {
  id: 'thedorey',
  allowedTools: ['epg_now', 'list_recordings', 'analysis_queue'],
};

describe('missingBuiltinTools', () => {
  it('names only the tools this build grants and the entry withholds', () => {
    expect(missingBuiltinTools(fresh, { id: 'thedorey', allowedTools: ['epg_now'] })).toEqual([
      'list_recordings',
      'analysis_queue',
    ]);
  });

  it('says nothing when the entry is up to date', () => {
    expect(
      missingBuiltinTools(fresh, {
        id: 'thedorey',
        allowedTools: ['epg_now', 'list_recordings', 'analysis_queue'],
      }),
    ).toEqual([]);
  });

  it('never calls a wildcard stale', () => {
    // `*` covers whatever the next release adds, so nagging about it would be
    // noise — and a hint people learn to ignore is worse than none.
    expect(missingBuiltinTools(fresh, { id: 'thedorey', allowedTools: ['*'] })).toEqual([]);
  });

  it('compares a server with itself, never two different ones', () => {
    // A user's own server (a different id, a different tool set) is not this
    // build's business.
    expect(
      missingBuiltinTools(fresh, { id: 'mine', allowedTools: ['lookup'] }),
    ).toEqual([]);
    expect(missingBuiltinTools(fresh, null)).toEqual([]);
    expect(missingBuiltinTools(null, { id: 'thedorey', allowedTools: [] })).toEqual([]);
  });
});
