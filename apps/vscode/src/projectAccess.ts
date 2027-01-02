/**
 * Who may change a project. Agents of other workspaces may read it and send
 * messages. This keeps agents out of each other's way. It does not stop a
 * hostile program that holds the token, because an agent states its own ID
 * and folder.
 */
import { sameRoot } from './projectRoot.js';

export type Access = 'change' | 'read';

/**
 * `change` needs the right to change the project that the call concerns.
 * `read` works for every project. `open` concerns the agent itself, its
 * messages or something that no project owns.
 */
export type ToolAccess = Access | 'open';

export const TOOL_ACCESS: Readonly<Record<string, ToolAccess>> = {
  // Like the lock hook, which every edit passes: whoever edits a file must be able to lock it.
  eh_acquire_lock: 'open',
  eh_release_lock: 'open',
  eh_wait_for_unlock: 'open',
  eh_check_lock: 'read',

  eh_list_agents: 'open',
  eh_send_message: 'open',
  eh_get_messages: 'open',
  eh_claim_handle: 'open',
  eh_heartbeat: 'open',
  eh_get_session: 'open',
  eh_purge_stale_agents: 'change',

  eh_list_plans: 'read',
  eh_get_plan: 'read',
  eh_get_task: 'read',
  eh_recommend_task: 'read',
  eh_get_team_status: 'read',
  eh_get_budget: 'read',
  eh_load_plan: 'change',
  eh_claim_task: 'change',
  eh_update_task: 'change',
  // Runs a command in the project of the plan.
  eh_verify_task: 'change',
  eh_retry_task: 'change',
  eh_cancel_task: 'change',
  eh_reassign_task: 'change',
  eh_auto_assign: 'change',
  eh_claim_orchestrator: 'change',
  eh_archive_plan: 'change',
  eh_delete_plan: 'change',
  eh_request_budget_increase: 'change',

  eh_spawn_agent: 'change',
  eh_stop_agent: 'change',
  eh_stop_all_workers: 'change',
  eh_create_worktree: 'change',
  eh_remove_worktree: 'change',

  // Roles and skills belong to the user and serve all projects.
  eh_list_roles: 'read',
  eh_assign_role: 'open',
  eh_sync_skills: 'open',
  eh_get_agent_profile: 'read',
  eh_recommend_agent: 'read',

  eh_read_shared: 'read',
  eh_get_shared_summary: 'read',
  eh_write_shared: 'change',
  eh_delete_shared: 'change',

  eh_query_graph: 'read',
  eh_curate_context: 'read',
  eh_scan_status: 'read',
  eh_build_graph: 'change',
  eh_extract_concepts: 'change',
  eh_rescan_files: 'change',

  eh_file_activity: 'read',
  eh_get_cached_read: 'read',
  eh_get_traces: 'read',
  eh_get_cost_insights: 'read',
  eh_search_events: 'read',
};

/** Roots come from `resolveProjectRoot`. `assigned` means that the plan's orchestrator gave the agent work, or is the agent. */
export function checkAccess(input: {
  agentRoot: string | null;
  targetRoot: string | null;
  sameWorkspace: boolean;
  assigned: boolean;
}): Access {
  const { agentRoot, targetRoot, sameWorkspace, assigned } = input;
  const sameProject = agentRoot !== null && targetRoot !== null && sameRoot(agentRoot, targetRoot);
  return sameProject || sameWorkspace || assigned ? 'change' : 'read';
}

/** What an agent is told that may only read. */
export function readOnlyError(input: {
  agentRoot: string | null;
  /** False if `agentRoot` is only assumed. */
  isAgentKnown: boolean;
  targetRoot: string | null;
  plan?: { id: string; orchestratorAgentId: string | null };
}): string {
  const { agentRoot, isAgentKnown, targetRoot, plan } = input;
  const orchestrator = plan?.orchestratorAgentId;
  const parts = targetRoot
    ? [
      `You may not change the project ${targetRoot}${agentRoot ? `, because you work in another workspace (${agentRoot})` : ''}.`,
      'Agents of other workspaces may only read it and send messages with eh_send_message.',
      'Agents that work there can change it, and agents that are started for one of its plans or get a task in it.',
    ]
    : [
      `You may not change ${plan ? `the plan ${plan.id}, which belongs to no known project` : 'anything, because your project is not known'}.`,
      'You may read and send messages with eh_send_message.',
    ];
  if (plan && !targetRoot) parts.push('Its orchestrator can change it, and agents that have a task in it.');
  if (orchestrator) parts.push(`The orchestrator is ${orchestrator}. Ask it for a task.`);
  if (!isAgentKnown) parts.push('Event Horizon does not know your project. Pass cwd with the absolute path of your project folder.');
  return parts.join(' ');
}
