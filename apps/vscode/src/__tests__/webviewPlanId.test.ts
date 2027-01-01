import { afterEach, describe, expect, it } from 'vitest';
import { planBoardManager, setWebviewSelectedPlanId, sharedKnowledge, webviewPlanId } from '../eventServer';

describe('webviewPlanId', () => {
  afterEach(() => {
    setWebviewSelectedPlanId(null);
    planBoardManager.clear();
  });

  it('is the selected plan, else the active one, else undefined', () => {
    expect(webviewPlanId()).toBeUndefined();
    const first = planBoardManager.loadPlan('# First\n- [ ] 1.1 A', 'inline');
    const second = planBoardManager.loadPlan('# Second\n- [ ] 1.1 A', 'inline');
    expect(webviewPlanId()).toBe(second.id);
    setWebviewSelectedPlanId(first.id);
    expect(webviewPlanId()).toBe(first.id);
  });

  it('files a note of the user under the plan the tab shows', () => {
    const shown = planBoardManager.loadPlan('# Shown\n- [ ] 1.1 A', 'inline');
    planBoardManager.loadPlan('# Other\n- [ ] 1.1 A', 'inline');
    setWebviewSelectedPlanId(shown.id);
    sharedKnowledge.write('note', 'x', 'plan', 'user', 'user', webviewPlanId());
    expect(sharedKnowledge.getAllEntries(shown.id).plan.map((e) => e.key)).toEqual(['note']);
    expect(sharedKnowledge.delete('note', 'plan', 'user', webviewPlanId())).toBe(true);
    expect(sharedKnowledge.getAllEntries(shown.id).plan).toEqual([]);
  });
});
