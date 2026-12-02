import { z } from 'zod';
import { toCompact } from '../core/items-repo.js';
import { NotFoundError, PolicyDeniedError } from '../core/errors.js';
import { MEMORY_KINDS } from '../core/types.js';
import { CONTEXT_TARGETS } from '../core/context-compiler.js';
import { sourcesView } from '../http/routes/sources.js';
import { normalizeIso, type McpRegistrationContext } from './shared.js';

export function registerReadTools(context: McpRegistrationContext): void {
  const { server, deps, client, canRead, guarded, resolveSensitivity } = context;
  const { commands } = deps;
  // ---------------- read surfaces ----------------

  server.registerTool(
    'search_context',
    {
      title: 'Search cross-app context',
      description:
        "Hybrid lexical, local-vector, and entity search over this namespace of the user's memory hub. Call this BEFORE planning or answering questions about the user's life, schedule, money, people, or work. Pass an array of queries to search several angles in ONE call (weighted rank-fusion merged). Results carry provenance, trust_state, and retrieval_sources. Unreviewed candidates are EXCLUDED by default. Use get_context_item for the full record.",
      inputSchema: {
        query: z
          .union([z.string(), z.array(z.string()).min(1).max(10)])
          .describe('Search query, or up to 10 queries to merge in one call (e.g. ["財務規劃", "報稅"])'),
        types: z.array(z.string()).optional().describe('Filter by item types, e.g. ["transaction","event"]'),
        sources: z.array(z.string()).optional().describe('Filter by source client ids (see list_context_sources)'),
        tags: z.array(z.string()).optional().describe('Only items carrying ALL of these tags'),
        entities: z.array(z.string()).optional().describe('Boost exact/partial structured entity matches'),
        entity_filters: z
          .array(z.string().min(1).max(200))
          .optional()
          .describe('Exact canonical entities to require, e.g. ["project:contexthub"]'),
        information_classes: z
          .array(z.enum(['source', 'memory', 'task_state']))
          .optional()
          .describe('Hard filter for persistent information role'),
        memory_kinds: z
          .array(z.enum(MEMORY_KINDS))
          .optional()
          .describe('Hard filter for reusable memory semantics'),
        claim_keys: z
          .array(z.string().min(3).max(500))
          .max(50)
          .optional()
          .describe('Exact single-winner claim identities, e.g. user:tim/preference:response_language/scope:contexthub'),
        mode: z.enum(['hybrid', 'lexical']).default('hybrid'),
        since: z.string().optional().describe('Only items on/after this ISO 8601 datetime'),
        until: z.string().optional().describe('Only items on/before this ISO 8601 datetime'),
        limit: z.number().int().min(1).max(50).default(10),
        include_private: z
          .boolean()
          .default(false)
          .describe('Request private items too. Honored only if this client is authorized server-side.'),
        include_candidates: z
          .boolean()
          .default(false)
          .describe('Also return your own UNREVIEWED candidates. For self-auditing — do not treat them as facts.'),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const queries = typeof args.query === 'string' ? [args.query] : args.query;
      const { sensitivity, note: privacyNote } = resolveSensitivity(args.include_private);
      const { items, totalMatched, retrieval, note } = commands.search(client, {
        queries,
        filters: {
          types: args.types,
          sources: args.sources,
          tags: args.tags,
          information_classes: args.information_classes,
          memory_kinds: args.memory_kinds,
          claim_keys: args.claim_keys,
          entity_filters: args.entity_filters,
          since: normalizeIso(args.since),
          until: normalizeIso(args.until),
          sensitivity,
        },
        limit: args.limit,
        mode: args.mode,
        entities: args.entities,
        includeCandidates: args.include_candidates,
      });
      return {
        total_matched: totalMatched,
        returned: items.length,
        retrieval,
        note: [privacyNote, note].filter(Boolean).join('; ') || undefined,
        hint:
          totalMatched > items.length
            ? 'More items matched than returned; narrow with types/sources/tags/since instead of paging.'
            : undefined,
        items,
      };
    }),
  );

  server.registerTool(
    'get_current_context',
    {
      title: 'Current state of the user',
      description:
        'What is true for the user RIGHT NOW in this namespace: active tasks (nearest deadline first), future events, latest durable states/facts/preferences/memories, and accepted insights — all trust_state=accepted only. Your own unreviewed candidates appear only as a count. Use when planning or prioritizing; search_context covers history.',
      inputSchema: {
        per_section: z.number().int().min(1).max(25).default(10),
        include_private: z.boolean().default(false),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const { sensitivity, note } = resolveSensitivity(args.include_private);
      return { note, ...commands.currentContext(client, { sensitivity, perSection: args.per_section }) };
    }),
  );

  server.registerTool(
    'curation_suggestions',
    {
      title: 'Find memory hygiene suggestions',
      description:
        'Read-only suggestions for duplicate, conflicting, stale, or expired working_state memories. Suggestions never mutate accepted memory; use human review and successor workflows to act on them.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      return { suggestions: commands.curationSuggestions(client, args.limit) };
    }),
  );

  server.registerTool(
    'get_recent_context',
    {
      title: 'Recent context timeline',
      description:
        "Chronological timeline of what recently happened in this namespace (most recent first). Use to catch up without a specific search term. For 'what is true now' prefer get_current_context; for a structured digest prefer get_context_brief.",
      inputSchema: {
        days: z.number().int().min(1).max(365).default(7).describe('Look-back window in days'),
        sources: z.array(z.string()).optional(),
        types: z.array(z.string()).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        include_private: z.boolean().default(false),
        include_candidates: z.boolean().default(false),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const since = new Date(Date.now() - args.days * 86_400_000).toISOString();
      const { sensitivity, note: privacyNote } = resolveSensitivity(args.include_private);
      const { items, nextCursor, note } = commands.recent(client, {
        days: args.days,
        filters: {
          sources: args.sources,
          types: args.types,
          since,
          sensitivity,
        },
        limit: args.limit,
        sort: 'occurred',
        includeCandidates: args.include_candidates,
      });
      return {
        window_days: args.days,
        returned: items.length,
        has_more: Boolean(nextCursor),
        note: [privacyNote, note].filter(Boolean).join('; ') || undefined,
        items: items.map((it) => toCompact(it)),
      };
    }),
  );

  server.registerTool(
    'get_context_item',
    {
      title: 'Get full context item',
      description:
        'Fetch one item in full — content, data payload, provenance (authority, evidence), trust_state, acceptance metadata, supersession links, review verdict. Your own rejected proposals are fetchable by id, including the review_note explaining why.',
      inputSchema: {
        id: z.string().describe('Item id from a previous search/timeline result'),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const item = commands.getItem(client, args.id);
      if (!item) throw new NotFoundError(`no item with id "${args.id}"`);
      return { item };
    }),
  );

  server.registerTool(
    'get_memory_history',
    {
      title: 'Version history of a memory',
      description:
        'Full audit trail of one item: every version snapshot (who changed what, when) and every review/adjudication event. Use to understand how a memory evolved or why it was accepted/rejected/superseded.',
      inputSchema: {
        id: z.string().describe('Item id'),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const history = commands.getHistory(client, args.id);
      if (!history) throw new NotFoundError(`no item with id "${args.id}"`);
      return history;
    }),
  );

  server.registerTool(
    'my_candidates',
    {
      title: 'Your pending proposals',
      description:
        'Lists YOUR memories still waiting for review (trust_state=candidate). They are invisible to every other reader until accepted. Use to avoid duplicate proposals and to refresh stale ones (revise_my_candidate).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const items = commands.listCandidates(client, 'my', args.limit);
      return { returned: items.length, items: items.map((it) => toCompact(it)) };
    }),
  );

  server.registerTool(
    'list_context_sources',
    {
      title: 'List context sources',
      description:
        'Lists every client feeding THIS namespace that you are authorized to read, with item counts per type and last activity. Call on first contact with the hub.',
      inputSchema: {},
    },
    guarded(() => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      return { sources: sourcesView(deps, client) };
    }),
  );

  server.registerTool(
    'get_context_brief',
    {
      title: 'Cross-source situational brief',
      description:
        "One-call digest of the user's recent situation in this namespace: latest highlights per source plus stats, optionally weighted toward a focus topic. Deterministic aggregation (no hidden LLM). Call ONCE at the start of planning work.",
      inputSchema: {
        days: z.number().int().min(1).max(90).default(14),
        focus: z.string().optional().describe('Optional topic keyword(s); adds a focused search section'),
        include_private: z.boolean().default(false),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const { sensitivity, note } = resolveSensitivity(args.include_private);
      const brief = commands.brief(client, { days: args.days, focus: args.focus, sensitivity });
      return note ? { note, ...brief } : brief;
    }),
  );

  server.registerTool(
    'compile_context',
    {
      title: 'Compile task-specific context',
      description:
        'Build an EPHEMERAL, token-budgeted context package for one task from accepted source projections, durable memories, and explicitly authorized operational state. The package is filtered by namespace, ACL, sensitivity, validity, lifecycle, relevance, freshness, authority, and deduplication. Unresolved single-winner claims are returned in conflicts[] and excluded instead of being silently selected. It is not stored as memory. Use the returned rendered_context as model input and package_id for optional outcome feedback.',
      inputSchema: {
        intent: z.string().min(1).max(10_000).describe('The task or decision this context must support'),
        queries: z.array(z.string().min(1).max(1000)).max(5).optional(),
        entities: z.array(z.string().min(1).max(200)).max(50).optional(),
        target_agent: z.enum(CONTEXT_TARGETS).default('generic'),
        token_budget: z.number().int().min(256).max(32_000).default(4000),
        retrieval_profile: z.enum(['standard', 'fact', 'exact_claim']).default('standard'),
        sources: z.array(z.string()).max(50).optional(),
        types: z.array(z.string()).max(50).optional(),
        tags: z.array(z.string()).max(50).optional(),
        information_classes: z.array(z.enum(['source', 'memory', 'task_state'])).max(3).optional(),
        memory_kinds: z.array(z.enum(MEMORY_KINDS)).max(MEMORY_KINDS.length).optional(),
        claim_keys: z
          .array(z.string().min(3).max(500))
          .max(50)
          .optional()
          .describe('Exact single-winner claim identities to compile'),
        entity_filters: z.array(z.string().min(1).max(200)).max(50).optional(),
        state_keys: z
          .array(z.string().min(1).max(200))
          .max(20)
          .optional()
          .describe('Exact operational state keys; each still requires a matching state read rule'),
        include_private: z.boolean().default(false),
        runtime_inputs: z.array(z.object({ kind: z.enum(['system_constraint', 'tool_result']), value: z.string().max(10_240) })).max(20).optional(),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const { sensitivity, note } = resolveSensitivity(args.include_private);
      const contextPackage = commands.compileContext(client, {
        intent: args.intent,
        queries: args.queries,
        target: args.target_agent,
        tokenBudget: args.token_budget,
        retrievalProfile: args.retrieval_profile,
        filters: {
          sources: args.sources,
          types: args.types,
          tags: args.tags,
          information_classes: args.information_classes,
          memory_kinds: args.memory_kinds,
          claim_keys: args.claim_keys,
          entity_filters: args.entity_filters,
          sensitivity,
        },
        stateKeys: args.state_keys,
        entities: args.entities,
        runtimeInputs: args.runtime_inputs,
      });
      return note ? { note, ...contextPackage } : contextPackage;
    }),
  );

  server.registerTool(
    'get_changes',
    { title: 'Refresh local cache pointers', description: 'Read visibility-filtered, metadata-only changes after a monotonic cursor. Federation v1 cache_pointer values contain only hub_item_id, revision, change_cursor, and cached_at; fetch current readable content from ContextHub instead of copying it into agent-local memory. Always persist next_cursor even when no visible events are returned.', inputSchema: { after: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(1000).default(100) } },
    guarded((args: any) => { if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope'); return commands.changes(client, args); }),
  );

  server.registerTool(
    'traverse_entity_graph',
    { title: 'Traverse entity graph', description: 'Traverse accepted entity definitions and relations with evidence ACLs applied at every step.', inputSchema: { entity: z.string().min(1).max(200), depth: z.number().int().min(1).max(3).default(2) } },
    guarded((args: any) => { if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope'); return commands.traverseGraph(client, args); }),
  );

}
