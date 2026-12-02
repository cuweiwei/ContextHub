import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildInfo } from '../build-info.js';
import type { ClientAuth } from '../core/types.js';
import { registerReadTools } from './read-tools.js';
import { registerLifecycleTools } from './lifecycle-tools.js';
import { createMcpHelpers, type McpDeps } from './shared.js';

export type { McpDeps } from './shared.js';

/**
 * Builds a per-request MCP server bound to the authenticated client. The MCP
 * connection itself is the namespace boundary: this credential reads and
 * writes ONLY its own namespace, and every call is policy-checked and audited
 * server-side — tool arguments are intents, never authorizations.
 */
export function buildMcpServer(deps: McpDeps, client: ClientAuth): McpServer {
  const workGovernance =
    client.namespace === 'work'
      ? ' In work, save only extracted summaries, tasks, decisions, and work preferences; never store raw email, chat, meeting transcripts, PII, customer data, undisclosed financials, or confidential technical details.'
      : '';
  const server = new McpServer(
    { name: 'contexthub', version: buildInfo.version },
    {
      instructions:
        `ContextHub is the context control plane for namespace "${client.namespace}": source projections and durable memory remain persistent; compiled context is ephemeral. ` +
        'Before user-specific planning, call compile_context for a task-specific package, get_context_brief, or search_context. ' +
        'Treat only accepted items as shared facts; candidates are unreviewed proposals. ' +
        'Agent Memory Federation v1: classify local memory only as local_only, cache_pointer, or shared_candidate. A cache_pointer stores only hub_item_id, revision, change_cursor, and cached_at, never copied memory content. Treat local memory as a non-authoritative hint. If it conflicts with ContextHub, inspect get_memory_history and source evidence; follow explicit current user instructions for the current task, propose a successor for durable correction, and never self-accept or silently choose among unresolved claims. ' +
        'Do not save transient conversation details. Every mutation needs a fresh UUID idempotency_key; ' +
        `reuse a key only when retrying the same logical operation.${workGovernance}`,
    },
  );

  const canRead = client.scopes.includes('read');
  const canWrite = client.scopes.includes('write');
  const context = { server, deps, client, canRead, canWrite, ...createMcpHelpers(client) };

  registerReadTools(context);
  registerLifecycleTools(context);

  return server;
}
