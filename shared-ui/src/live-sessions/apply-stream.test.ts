import { describe, expect, it } from 'bun:test';
import type { SessionStreamData } from './useSessionStream';
import type { LiveSessionEvent } from './types';
import { applyStream, type PushedInput } from './apply-stream';

const event = (seq: number, text = String(seq)) => ({ seq, kind: 'assistant_text', payload: { text }, source_id: String(seq), created_at: '' }) as LiveSessionEvent;
const initial = (): SessionStreamData => ({ session: { id: 's', revision: 1 } as SessionStreamData['session'], viewer: { id: 'u', name: 'A' }, inputs: [], events: [event(1)], page: { agentId: null, events: [event(1)], dependencies: [], before: 1, after: 1, hasOlder: false, hasNewer: false, through: 1, readThrough: 1 } });
const input = (revision: number): PushedInput => ({ id: 'i', kind: 'message', state: 'queued', reason: null, revision, author_user_id: 'u', author_name: 'A', text: 'hello', created_at: '', consumed_seq: null, removed: false });

describe('applyStream', () => {
  it('appends overlapping batches and detects a missing range', () => {
    const { data } = applyStream(initial(), { kind: 'events', from_seq: 0, to_seq: 2, events: [event(1), event(2)] });
    expect(data.page?.readThrough).toBe(2);
    expect(data.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(applyStream(data, { kind: 'events', from_seq: 4, to_seq: 5, events: [event(5)] }).gap).toEqual([2, 5]);
    expect(applyStream(data, { kind: 'events', from_seq: 2, to_seq: 3 }).gap).toEqual([2, 3]);
  });
  it('patches an already-read event without moving the cursor', () => {
    const result = applyStream(initial(), { kind: 'events', from_seq: 0, to_seq: 1, events: [event(1, 'enriched')], patch: true });
    expect(result.data.events[0].payload.text).toBe('enriched');
    expect(result.data.page?.readThrough).toBe(1);
  });
  it('keeps tombstone revisions so a late input cannot reappear', () => {
    const first = applyStream(initial(), { kind: 'input', input: input(1) }).data;
    expect(first.inputs[0].mine).toBe(true);
    const removed = applyStream(first, { kind: 'input', input: { ...input(2), removed: true } }).data;
    expect(removed.inputs).toEqual([]);
    expect(applyStream(removed, { kind: 'input', input: input(1) }).data.inputs).toEqual([]);
  });
  it('keeps a consumed message on screen until the event that replaces it arrives', () => {
    const queued = applyStream(initial(), { kind: 'input', input: input(1) }).data;
    const consumed = applyStream(queued, { kind: 'input', input: { ...input(2), state: 'consumed', consumed_seq: 2 } }).data;
    expect(consumed.inputs.map((i) => i.id)).toEqual(['i']);
    const shown = applyStream(consumed, { kind: 'events', from_seq: 1, to_seq: 2, events: [event(2)] }).data;
    expect(shown.inputs).toEqual([]);
  });
  it('asks for current state when pushed events open or resolve an approval, or end a turn', () => {
    for (const kind of ['permission_request', 'permission_resolved', 'turn_settled']) {
      const pushed = { ...event(2), kind } as LiveSessionEvent;
      const result = applyStream(initial(), { kind: 'events', from_seq: 1, to_seq: 2, events: [pushed] });
      expect(result.refresh).toBe(true);
      expect(result.data.page?.readThrough).toBe(2);
    }
  });
  it('asks for current state when the open approval count changes', () => {
    const data = initial();
    data.session.open_approval_count = 0;
    expect(applyStream(data, { kind: 'session', session: { id: 's', revision: 2, open_approval_count: 1 } }).refresh).toBe(true);
    expect(applyStream(data, { kind: 'session', session: { id: 's', revision: 2, open_approval_count: 0 } }).refresh).toBeFalsy();
  });
  it('applies the attempt time a wake pushes with the waking flag', () => {
    const result = applyStream(initial(), { kind: 'session', session: { id: 's', revision: 2, status: 'starting', waking: true, attempt_started_at: '2026-12-18T10:00:05Z' } });
    expect(result.data.session).toMatchObject({ waking: true, attempt_started_at: '2026-12-18T10:00:05Z' });
  });
  it('does not apply stale session fields or incomplete inputs', () => {
    const data = initial();
    expect(applyStream(data, { kind: 'session', session: { id: 's', revision: 1, title: 'stale' } }).data).toBe(data);
    expect(applyStream(data, { kind: 'input', input: { ...input(1), text: null } }).refresh).toBe(true);
  });
});
