/**
 * Asks the user before the verify command of a plan runs. The host decides and
 * keeps the answers in the shared state. The question appears in the window that
 * has the project of the plan open. An answer that comes after the agent's call
 * has ended counts for its next call.
 */
import { pathKey } from './projectRoot.js';
import type { StateHolder } from './session/slices.js';
import type { WindowRegistry } from './session/windowRegistry.js';
import type { WindowRequests } from './session/workers.js';

export type VerifyAnswer = 'once' | 'always' | 'refuse';

interface VerifyCommand {
  /** Folder in which the command runs. */
  project: string;
  command: string;
}

export interface VerifyQuestion extends VerifyCommand {
  taskId: string;
}

/** Part of the shared state. */
export interface VerifyState {
  /** Commands that run without a question. */
  always: VerifyCommand[];
  /** Answers for the next call of an agent. */
  next: Array<VerifyCommand & { answer: 'once' | 'refuse'; at: number }>;
}

export const NO_VERIFY_APPROVALS: VerifyState = { always: [], next: [] };

export type VerifyPermit = { allowed: true } | { allowed: false; error: string };

export interface VerifyApprovalsOptions {
  windowId: string;
  state: StateHolder<VerifyState>;
  windows: Pick<WindowRegistry, 'windowForPath'>;
  /** The functions of SharedSession that reach other windows. */
  requests: WindowRequests & { request(method: string, params: unknown): Promise<unknown> };
  isHost(): boolean;
  /** The user's setting. */
  mustAsk(): boolean;
  /** Shows the question in this window. Null if the user closes it. */
  ask(question: VerifyQuestion): Promise<VerifyAnswer | null>;
  waitMs?: number;
  retryMs?: number;
}

const ASK = 'verify.ask';
const ANSWER = 'verify.answer';
/** Agents give up on a tool after about a minute, and the command needs time as well. */
const WAIT_MS = 30_000;
const RETRY_MS = 1000;
/** How often a window repeats an answer that finds no host. */
const MAX_RETRIES = 600;
const LATE_ANSWER_MS = 24 * 60 * 60 * 1000;
/** Longer texts cannot be judged by reading them. */
const MAX_COMMAND = 10_000;

/** What ends the wait of a call. `again`: another call has used the answer. */
type Outcome = VerifyAnswer | 'closed' | 'again' | 'timeout';

/** `again`: an answer was given, and another call has used it. */
type AskParams = VerifyQuestion & { again: boolean };

const keyOf = ({ project, command }: VerifyCommand): string => JSON.stringify([pathKey(project), command]);

/** The command needs the user's answer again. */
export function takeBackApproval(state: StateHolder<VerifyState>, command: VerifyCommand): void {
  const key = keyOf(command);
  const { always, next } = state.get();
  const isOther = (entry: VerifyCommand): boolean => keyOf(entry) !== key;
  state.set({ always: always.filter(isOther), next: next.filter(isOther) });
}

const ASK_LATER = 'Tell the user, continue with other work, and call eh_verify_task again later. Do not run the command in another way.';

export class VerifyApprovals {
  /** Calls that wait for an answer, oldest first. */
  private readonly waiting = new Map<string, Set<(outcome: Outcome) => void>>();
  /** Questions of this window, until the host has the answer. */
  private readonly shown = new Map<string, { answered: boolean }>();

  constructor(private readonly options: VerifyApprovalsOptions) {
    const { requests } = options;
    requests.handleInWindow(ASK, (question) => this.show(question as AskParams));
    requests.handle(ANSWER, (params) => {
      // The state of a new host is not complete before it is the host; the window tries again.
      if (!options.isHost()) throw new Error('This window is not the host yet');
      const { project, command, answer } = params as VerifyCommand & { answer: VerifyAnswer | 'closed' };
      this.take({ project, command }, answer);
    });
  }

  // ── Host ──

  /** Whether the command may run now, once. Waits some time for the user's answer. */
  async permit(question: VerifyQuestion): Promise<VerifyPermit> {
    if (!this.options.mustAsk()) return { allowed: true };
    if (question.command.length > MAX_COMMAND) {
      return { allowed: false, error: `The verify command has more than ${MAX_COMMAND} characters, which nobody can check. Put it in a script file.` };
    }
    const key = keyOf(question);
    let again = false;
    const end = Date.now() + (this.options.waitMs ?? WAIT_MS);
    for (;;) {
      let outcome: Outcome | null = this.stored(key);
      if (!outcome) {
        // Waits first: a window could answer at once.
        const wait = this.waitFor(key, end - Date.now());
        this.askIn({ ...question, again }).catch(() => this.wake(key, 'closed'));
        outcome = await wait;
      }
      switch (outcome) {
        case 'again':
          again = true;
          break;
        case 'always':
        case 'once':
          return { allowed: true };
        case 'refuse':
          return { allowed: false, error: 'The user refused to run the verify command of this task. Do not run it in another way, and do not ask again unless the user wants it.' };
        case 'closed':
          return { allowed: false, error: `The question about the verify command was closed without an answer. ${ASK_LATER}` };
        case 'timeout':
          return { allowed: false, error: `The user has not yet allowed the verify command of this task. The question is open in the editor, and an answer also counts later. ${ASK_LATER}` };
      }
    }
  }

  private change(edit: (state: VerifyState) => VerifyState): void {
    this.options.state.set(edit(this.options.state.get()));
  }

  private stored(key: string): VerifyAnswer | null {
    const { always, next } = this.options.state.get();
    if (always.some((entry) => keyOf(entry) === key)) return 'always';
    const isFresh = ({ at }: { at: number }): boolean => Date.now() - at < LATE_ANSWER_MS;
    const found = next.find((entry) => keyOf(entry) === key && isFresh(entry));
    if (found) this.change((state) => ({ ...state, next: state.next.filter((entry) => keyOf(entry) !== key && isFresh(entry)) }));
    return found?.answer ?? null;
  }

  private take(command: VerifyCommand, answer: VerifyAnswer | 'closed'): void {
    const key = keyOf(command);
    if (answer === 'always') {
      this.change(({ always, next }) => ({
        always: [...always.filter((entry) => keyOf(entry) !== key), command],
        next: next.filter((entry) => keyOf(entry) !== key),
      }));
    } else if (answer !== 'closed' && !this.waiting.has(key)) {
      this.change((state) => ({
        ...state,
        next: [...state.next.filter((entry) => keyOf(entry) !== key), { ...command, answer, at: Date.now() }],
      }));
    }
    this.wake(key, answer);
  }

  private waitFor(key: string, ms: number): Promise<Outcome> {
    if (ms <= 0) return Promise.resolve('timeout');
    return new Promise((resolve) => {
      const waiters = this.waiting.get(key) ?? new Set();
      const done = (outcome: Outcome): void => {
        clearTimeout(timer);
        waiters.delete(done);
        if (waiters.size === 0) this.waiting.delete(key);
        resolve(outcome);
      };
      const timer = setTimeout(() => done('timeout'), ms);
      waiters.add(done);
      this.waiting.set(key, waiters);
    });
  }

  /** "Run once" is for one call; the others ask again. */
  private wake(key: string, outcome: Outcome): void {
    [...this.waiting.get(key) ?? []].forEach((done, i) => done(outcome === 'once' && i > 0 ? 'again' : outcome));
  }

  private async askIn(question: AskParams): Promise<void> {
    const { windowId: own, windows, requests } = this.options;
    const windowId = windows.windowForPath(question.project)?.windowId ?? own;
    try {
      await requests.requestWindow(windowId, ASK, question);
    } catch (err) {
      if (windowId === own) throw err;
      await requests.requestWindow(own, ASK, question);
    }
  }

  // ── Any window ──

  /** Returns at once; the answer goes to whichever window is the host then. */
  private show({ again, ...question }: AskParams): void {
    const { project, command } = question;
    const key = keyOf(question);
    const current = this.shown.get(key);
    // The answer on its way is for this call too, unless another call has used it.
    if (current && !(again && current.answered)) return;
    const entry = { answered: false };
    this.shown.set(key, entry);
    void this.options.ask(question)
      .catch((err: unknown) => {
        console.warn('[Event Horizon] Could not ask about a verify command:', err);
        return null;
      })
      .then((answer) => {
        entry.answered = true;
        return this.send({ project, command, answer: answer ?? 'closed' });
      })
      .finally(() => { if (this.shown.get(key) === entry) this.shown.delete(key); });
  }

  private async send(answer: VerifyCommand & { answer: VerifyAnswer | 'closed' }): Promise<void> {
    await retryUntilHost(() => this.options.requests.request(ANSWER, answer), answer.answer !== 'closed', this.options.retryMs);
  }
}

/** Sends the user's answer. Between two hosts there is nobody to take it, so this tries again if it `matters`. */
export async function retryUntilHost(send: () => Promise<unknown>, matters: boolean, retryMs = RETRY_MS): Promise<unknown> {
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await send();
    } catch {
      if (!matters) break;
      await new Promise<void>((resolve) => { setTimeout(resolve, retryMs).unref?.(); });
    }
  }
  return undefined;
}
