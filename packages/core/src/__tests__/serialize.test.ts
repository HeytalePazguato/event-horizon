import { describe, it, expect, vi } from 'vitest';
import { AgentStateManager } from '../agentState.js';
import { MetricsEngine } from '../metricsEngine.js';
import type { AgentEvent, AgentEventType } from '../events.js';

const viaJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let nextId = 0;
function event(type: AgentEventType, payload: Record<string, unknown> = {}, agentId = 'a1', timestamp = 1000): AgentEvent {
  return { id: `e${++nextId}`, agentId, agentName: agentId, agentType: 'claude-code', type, timestamp, payload };
}

describe('AgentStateManager serialization', () => {
  function filled(): AgentStateManager {
    const m = new AgentStateManager();
    m.apply(event('agent.spawn', { cwd: '/repo' }));
    m.apply(event('task.start', { complexity: 3, modelName: 'opus' }));
    m.apply(event('task.start', { taskId: 'custom' }, 'a2'));
    m.apply(event('task.progress', { taskId: 'custom', progress: 0.5 }, 'a2'));
    m.apply(event('agent.waiting', {}, 'a3'));
    return m;
  }

  const getters = (m: AgentStateManager) => ({
    agents: m.getAllAgents(),
    tasks: m.getAllTasks(),
    one: m.getAgent('a1'),
    task: m.getTask('custom'),
    forAgent: m.getTasksForAgent('a2'),
  });

  it('round-trips through JSON without firing onChange', () => {
    const source = filled();
    const target = new AgentStateManager();
    const listener = vi.fn();
    target.onChange(listener);
    target.apply(event('agent.spawn', {}, 'leftover'));
    listener.mockClear();

    target.restore(viaJson(source.serialize()));

    expect(getters(target)).toEqual(getters(source));
    expect(listener).not.toHaveBeenCalled();
    // The task counter continues, so generated IDs do not collide.
    source.apply(event('task.start', {}, 'a3'));
    target.apply(event('task.start', {}, 'a3'));
    expect(target.getAllTasks()).toEqual(source.getAllTasks());
  });

  it('does not share objects and repairs non-finite numbers', () => {
    const source = new AgentStateManager();
    source.apply(event('task.start', { taskId: 't', complexity: Infinity }));
    const data = viaJson(source.serialize());
    const target = new AgentStateManager();
    target.restore(data);
    expect(target.getTask('t')?.complexity).toBe(1);
    data.agents[0].name = 'changed';
    source.serialize().agents[0].name = 'changed';
    expect(target.getAgent('a1')?.name).toBe('a1');
    expect(source.getAgent('a1')?.name).toBe('a1');
  });

  it('accepts data with missing fields', () => {
    const m = filled();
    m.restore({ tasks: [{ id: 'task-7', agentId: 'a', progress: 0, complexity: 1, startedAt: 1 }] });
    expect(m.getAllAgents()).toEqual([]);
    m.apply(event('task.start'));
    expect(m.getTask('task-8')).toBeDefined();
  });

  it('fires onChange on every listener only for real changes', () => {
    const m = filled();
    const first = vi.fn();
    const second = vi.fn();
    m.onChange(first);
    m.onChange(second);

    m.apply(event('agent.spawn'));
    m.apply(event('agent.waiting', {}, 'a3'));
    m.apply(event('tool.call', {}, 'a1'));
    m.apply(event('data.transfer'));
    m.apply(event('agent.terminate', {}, 'unknown'));
    expect(first).not.toHaveBeenCalled();

    m.apply(event('task.progress', { taskId: 'custom', progress: 0.9 }, 'a2'));
    m.apply(event('agent.terminate', {}, 'a2'));
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
  });
});

describe('MetricsEngine serialization', () => {
  function filled(): MetricsEngine {
    const m = new MetricsEngine();
    m.process(event('agent.spawn'));
    m.process(event('tool.call', { toolName: 'Read', inputTokens: 10, outputTokens: 5 }));
    m.process(event('agent.error', { isToolFailure: true }));
    m.process(event('task.start'));
    m.process(event('task.start', { isSubagent: true }));
    m.setResolvedCost('a1', 1.25, true);
    m.process(event('tool.call', {}, 'gone'));
    m.process(event('agent.terminate', {}, 'gone'));
    return m;
  }

  const getters = (m: MetricsEngine) => ({
    all: m.getAllMetrics(),
    one: m.getMetrics('a1'),
    gone: m.getMetrics('gone'),
  });

  it('round-trips through JSON without firing onChange', () => {
    const source = filled();
    const target = new MetricsEngine();
    const listener = vi.fn();
    target.onChange(listener);

    target.restore(viaJson(source.serialize()));

    expect(getters(target)).toEqual(getters(source));
    expect(target.serialize()).toEqual(source.serialize());
    expect(listener).not.toHaveBeenCalled();
    // The decaying load continues from the same value.
    for (const m of [source, target]) m.process(event('file.read', {}, 'a1', 2000));
    expect(getters(target)).toEqual(getters(source));
  });

  it('does not share the tool breakdown', () => {
    const source = filled();
    const data = source.serialize();
    const target = new MetricsEngine();
    target.restore(data);
    data.metrics[0].toolBreakdown.Read = 99;
    expect(source.getMetrics('a1')?.toolBreakdown.Read).toBe(1);
    expect(target.getMetrics('a1')?.toolBreakdown.Read).toBe(1);
  });

  it('replaces non-finite and missing fields with defaults', () => {
    const source = new MetricsEngine();
    source.process(event('tool.call', { inputTokens: Infinity }));
    const target = new MetricsEngine();
    target.restore(viaJson(source.serialize()));
    expect(target.getMetrics('a1')?.inputTokens).toBe(-1);
    target.restore({});
    expect(target.getAllMetrics()).toEqual([]);
  });

  it('fires onChange only for real changes', () => {
    const m = filled();
    const listener = vi.fn();
    m.onChange(listener);

    m.setResolvedCost('a1', 1.25, true);
    m.remove('unknown');
    m.process(event('agent.terminate', {}, 'gone'));
    expect(listener).not.toHaveBeenCalled();

    m.setResolvedCost('a1', 2, false);
    m.process(event('tool.call'));
    m.remove('gone');
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
