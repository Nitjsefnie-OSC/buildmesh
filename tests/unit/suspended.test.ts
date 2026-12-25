import { describe, expect, it } from 'vitest';
import { hasLostConversation } from '../../src/lib/suspended';

const suspended = { status: 'suspended', cli_session_id: null, provider: 'claude' } as const;

describe('hasLostConversation', () => {
  it.each([
    ['a suspended agent without a saved session', suspended, false, true],
    ['a suspended agent with an empty session id', { ...suspended, cli_session_id: '' }, false, true],
    ['a suspended agent with a saved session', { ...suspended, cli_session_id: 'abc' }, false, false],
    ['a suspended agent that a Circuit manages', suspended, true, false],
    ['a running agent', { ...suspended, status: 'running' as const }, false, false],
    ['a suspended Terminal', { ...suspended, provider: 'terminal' }, false, false],
  ])('%s', (_name, node, isCircuitManaged, expected) => {
    expect(hasLostConversation(node, isCircuitManaged)).toBe(expected);
  });
});
