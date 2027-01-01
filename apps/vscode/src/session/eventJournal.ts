/**
 * Events since the host last saved its database, in every window. A new host
 * adds them to the database once that is open, so the switch never waits for it.
 *
 * The host numbers the events. A window that joins fetches the whole journal
 * and hands over what it has and the new host does not.
 */
import type { AgentEvent } from '@event-horizon/core';
import type { HostLink } from './hostLink';
import type { ReplicaLink } from './replicaLink';

export interface JournalEntry {
  event: AgentEvent;
  /** Folder that the event belongs to. */
  workspace?: string;
  /** The event counts in the stored session of its agent. */
  session?: boolean;
}

interface Position {
  /** Names the host that has given the numbers. */
  source: string;
  last: number;
}

interface Journal extends Position {
  entries: JournalEntry[];
}

interface JoinAnswer {
  journal: Journal;
  /** The host lacks events after this number of the journal that the window had. */
  missingAfter?: number;
}

/**
 * Limit in every window, in characters of JSON. The host saves its database
 * long before; only without a working database the oldest events drop out.
 */
const MAX_SIZE = 16 * 1024 * 1024;
/** Like the changes of the state, which usually take the events along. */
const SEND_MS = 50;
const EVENTS = 'journal.events';
const SAVED = 'journal.saved';
const JOIN = 'journal.join';
const ADD = 'journal.add';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The valid entries in data of another window or of a file. */
export function readEntries(value: unknown): JournalEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is JournalEntry =>
    isObject(entry) && isObject(entry.event) && ['id', 'agentId', 'type'].every((key) => typeof (entry.event as Record<string, unknown>)[key] === 'string'));
}

export class EventJournal {
  private items: Array<{ entry: JournalEntry; size: number }> = [];
  private total = 0;
  private position: Position = { source: '', last: 0 };
  /** What this window had when it became host. */
  private inherited: Position = this.position;
  /** Events up to this number left the journal without being saved. */
  private droppedTo = 0;
  private sentTo = 0;
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private link: HostLink | null = null;
  private readonly listeners: Array<(entries: JournalEntry[]) => void> = [];

  /** Number of the newest event. */
  get last(): number {
    return this.position.last;
  }

  /** Characters of JSON. */
  get size(): number {
    return this.total;
  }

  /** Oldest first. */
  entries(): JournalEntry[] {
    return this.items.map(({ entry }) => entry);
  }

  add(entry: JournalEntry): void {
    this.push(entry);
    if (this.link) this.sendTimer ??= setTimeout(() => this.send(), SEND_MS);
  }

  /** Adds events of an earlier host that are not in the journal yet. */
  adopt(entries: JournalEntry[]): void {
    const known = new Set(this.items.map(({ entry }) => entry.event.id));
    const added = entries.filter(({ event }) => !known.has(event.id));
    if (added.length === 0) return;
    for (const entry of added) this.add(entry);
    for (const listener of this.listeners) listener(added);
  }

  onAdopt(listener: (entries: JournalEntry[]) => void): void {
    this.listeners.push(listener);
  }

  /** The database file now holds all events up to `number`. */
  markSaved(number: number): void {
    this.trim(number);
    this.broadcast(SAVED, { source: this.position.source, last: number });
  }

  // ── Host ──

  /** Call it for every new link, before windows can have joined. */
  serve(link: HostLink): void {
    link.handle(JOIN, (params): JoinAnswer => {
      const theirs = isObject(params) ? params : {};
      // Of a journal that this window did not have, everything is missing.
      const known = theirs.source === this.inherited.source ? this.inherited.last : 0;
      const lacks = theirs.source !== '' && theirs.source !== this.position.source && Number(theirs.last) > known;
      return { journal: { ...this.position, entries: this.entries() }, ...(lacks && { missingAfter: known }) };
    });
    link.handle(ADD, (entries) => this.adopt(readEntries(entries)));
  }

  /** From now on this window gives the numbers. */
  lead(link: HostLink, source: string): void {
    this.inherited = this.position;
    this.position = { source, last: this.position.last };
    this.sentTo = this.position.last;
    this.link = link;
  }

  endLead(): void {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    this.link = null;
  }

  /** Sends new events to the other windows at once. */
  send(): void {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    const count = Math.min(this.last - this.sentTo, this.items.length);
    this.sentTo = this.last;
    if (count > 0) this.broadcast(EVENTS, { ...this.position, entries: this.entries().slice(-count) });
  }

  /** False when events left the journal without being saved. */
  get isComplete(): boolean {
    return this.droppedTo === 0;
  }

  // ── Replica ──

  /** Follows the journal of the host. */
  async follow(link: ReplicaLink): Promise<void> {
    /** Messages before the answer, which may already contain them. */
    let early: Array<[string, unknown]> | null = [];
    link.onMessage((message) => {
      if (message.type !== 'event') return;
      if (early) early.push([message.name, message.data]);
      else this.receive(message.name, message.data);
    });
    const answer = (await link.request(JOIN, this.position)) as JoinAnswer;
    if (answer.missingAfter !== undefined) {
      const missing = Math.min(this.last - answer.missingAfter, this.items.length);
      if (missing > 0) void link.request(ADD, this.entries().slice(-missing)).catch(() => { /* the host has closed */ });
    }
    const { source, last, entries } = answer.journal;
    this.items = [];
    this.total = 0;
    this.droppedTo = 0;
    this.position = { source, last: last - entries.length };
    for (const entry of readEntries(entries)) this.push(entry);
    for (const [name, data] of early) this.receive(name, data);
    early = null;
  }

  private receive(name: string, data: unknown): void {
    if (!isObject(data) || data.source !== this.position.source) return;
    const last = Number(data.last);
    if (name === SAVED) {
      this.trim(last);
    } else if (name === EVENTS) {
      const entries = readEntries(data.entries);
      for (const entry of entries.slice(Math.max(0, entries.length - (last - this.last)))) this.push(entry);
    }
  }

  private push(entry: JournalEntry): void {
    const size = JSON.stringify(entry).length;
    this.items.push({ entry, size });
    this.total += size;
    this.position = { ...this.position, last: this.last + 1 };
    while (this.total > MAX_SIZE) {
      this.total -= this.items.shift()!.size;
      this.droppedTo = this.last - this.items.length;
    }
  }

  private trim(number: number): void {
    const count = Math.max(0, this.items.length - (this.last - number));
    for (const { size } of this.items.splice(0, count)) this.total -= size;
    if (number >= this.droppedTo) this.droppedTo = 0;
  }

  private broadcast(name: string, data: unknown): void {
    if (this.link && this.link.windows().length > 1) this.link.broadcast({ type: 'event', name, data });
  }
}
