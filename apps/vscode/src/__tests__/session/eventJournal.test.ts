import type { AgentEvent } from '@event-horizon/core';
import { describe, expect, it } from 'vitest';
import { EventJournal, type JournalEntry } from '../../session/eventJournal';
import type { HostLink } from '../../session/hostLink';
import type { LinkMessage } from '../../session/protocol';
import type { ReplicaLink } from '../../session/replicaLink';

const entry = (id: string, size = 0): JournalEntry =>
  ({ event: { id, agentId: 'a', agentName: 'A', agentType: 'claude-code', type: 'tool.call', timestamp: 1, payload: { text: 'x'.repeat(size) } } as AgentEvent });
const ids = (journal: EventJournal): string[] => journal.entries().map((e) => e.event.id);

/** Links without a network; everything passes through JSON. */
function connect(host: EventJournal, source: string) {
  const handlers = new Map<string, (params: unknown, windowId: string) => unknown>();
  const listeners: Array<(message: LinkMessage) => void> = [];
  const hostLink = {
    handle: (method: string, handler: (params: unknown, windowId: string) => unknown) => { handlers.set(method, handler); },
    onWindowChange: () => {},
    windows: () => Array.from({ length: 1 + listeners.length }),
    broadcast: (message: LinkMessage) => { for (const fn of listeners) fn(JSON.parse(JSON.stringify(message))); },
  } as unknown as HostLink;
  host.serve(hostLink);
  host.lead(hostLink, source);
  const join = (replica: EventJournal): Promise<void> => replica.follow({
    onMessage: (fn: (message: LinkMessage) => void) => { listeners.push(fn); },
    request: async (method: string, params: unknown) => {
      const answer = handlers.get(method)!(JSON.parse(JSON.stringify(params)), 'b');
      return answer === undefined ? undefined : JSON.parse(JSON.stringify(answer));
    },
  } as unknown as ReplicaLink);
  return { join };
}

describe('EventJournal', () => {
  it('gives a replica all unsaved events once, also those sent during the join', async () => {
    const host = new EventJournal();
    const replica = new EventJournal();
    const { join } = connect(host, 's1');
    host.add(entry('1'));
    const joining = join(replica);
    host.add(entry('2'));
    host.send();
    await joining;
    host.add(entry('3'));
    host.send();
    expect(ids(replica)).toEqual(['1', '2', '3']);
    host.markSaved(2);
    expect(ids(host)).toEqual(['3']);
    expect(ids(replica)).toEqual(['3']);
  });

  it('gets what the new host did not receive from another window', async () => {
    const old = new EventJournal();
    const behind = new EventJournal();
    const complete = new EventJournal();
    const first = connect(old, 's1');
    old.add(entry('1'));
    await first.join(behind);
    old.add(entry('2'));
    await first.join(complete);

    const adopted: JournalEntry[] = [];
    behind.onAdopt((entries) => adopted.push(...entries));
    await connect(behind, 's2').join(complete);
    behind.send();
    expect(ids(behind)).toEqual(['1', '2']);
    expect(ids(complete)).toEqual(['1', '2']);
    expect(adopted.map((e) => e.event.id)).toEqual(['2']);
  });

  it('gives a new window that has become host the whole journal', async () => {
    const old = new EventJournal();
    const replica = new EventJournal();
    old.add(entry('1'));
    await connect(old, 's1').join(replica);
    const fresh = new EventJournal();
    await connect(fresh, 's2').join(replica);
    expect(ids(fresh)).toEqual(['1']);
  });

  it('keeps what it has received when the host ends before it gives the journal', async () => {
    const replica = new EventJournal();
    const listeners: Array<(message: LinkMessage) => void> = [];
    await expect(replica.follow({
      onMessage: (fn: (message: LinkMessage) => void) => { listeners.push(fn); },
      request: async () => {
        for (const fn of listeners) fn({ type: 'event', name: 'journal.events', data: { source: 's', last: 1, entries: [entry('1')] } });
        throw new Error('ended');
      },
    } as unknown as ReplicaLink)).rejects.toThrow('ended');
    expect(ids(replica)).toEqual(['1']);
  });

  it('drops the oldest events at its limit, and says so until the rest is saved', () => {
    const journal = new EventJournal();
    for (const id of ['1', '2', '3']) journal.add(entry(id, 7 * 1024 * 1024));
    expect(ids(journal)).toEqual(['2', '3']);
    expect(journal.isComplete).toBe(false);
    journal.markSaved(3);
    expect(journal.isComplete).toBe(true);
    expect(journal.size).toBe(0);
  });
});
