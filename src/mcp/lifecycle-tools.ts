import { z } from 'zod';
import { PolicyDeniedError, NotFoundError, ValidationError } from '../core/errors.js';
import { DECAY_POLICIES, MEMORY_KINDS, newItemSchema, STATUSES } from '../core/types.js';
import { normalizeIso, type McpRegistrationContext } from './shared.js';

export function registerLifecycleTools(context: McpRegistrationContext): void {
  const { server, deps, client, canRead, canWrite, guarded } = context;
  const { commands } = deps;
  // ---------------- memory lifecycle ----------------

  const saveMemoryShape = {
    type: z
      .string()
      .min(1)
      .max(64)
      .describe(
        'Policy-controlled item type: fact/preference/contact/state/memory for durable knowledge, insight for reviewed inferences, task for follow-ups, note for free text. memory_kind separately describes reusable memory semantics.',
      ),
    title: z.string().min(1).max(500).describe('Short one-line summary'),
    content: z.string().max(50_000).default('').describe('Full detail, plain text or markdown'),
    data: z.unknown().optional().describe('Optional structured JSON payload'),
    tags: z.array(z.string()).max(50).default([]),
    entities: z
      .array(z.string())
      .max(50)
      .default([])
      .describe('Related entities as "kind:name", e.g. ["person:王小明", "project:Q3-report"]'),
    confidence: z.number().min(0).max(1).optional().describe('How sure you are (insights)'),
    memory_kind: z
      .enum(MEMORY_KINDS)
      .describe('Required reusable semantics: fact/preference/decision/experience/procedure/relationship/working_state.'),
    derived_from: z
      .array(z.string())
      .max(20)
      .default([])
      .describe('Insights only: ids of the NON-insight items this inference is based on'),
    occurred_at: z.string().optional().describe('When the underlying event happened (ISO 8601)'),
    expires_at: z.string().optional().describe('Optional TTL (ISO 8601)'),
    valid_from: z.string().optional().describe('When this assertion starts being valid (ISO 8601)'),
    valid_until: z.string().optional().describe('When this assertion stops being valid (ISO 8601)'),
    last_verified_at: z.string().optional().describe('Last explicit verification time (ISO 8601)'),
    decay_policy: z.enum(DECAY_POLICIES).optional().describe('none, standard, or rapid relevance decay'),
    claim_key: z
      .string()
      .min(3)
      .max(500)
      .optional()
      .describe('Optional slash-separated kind:value identity for a fact that should have one current winner.'),
    sensitivity: z.enum(['normal', 'private']).default('normal'),
    status: z.enum(STATUSES).default('active'),
    source_item_id: z
      .string()
      .optional()
      .describe('Stable key: reuse it to refresh YOUR still-unreviewed candidate in place'),
    idempotency_key: z
      .string()
      .min(1)
      .max(200)
      .describe('REQUIRED: a UUID you generate per logical write; retries with the same key are safe'),
  };

  server.registerTool(
    'save_memory',
    {
      title: 'Save a memory',
      description:
        `Write a durable memory into the hub (recorded as source "${client.id}", provenance authority=${client.principalKind === 'agent' ? 'agent' : 'user/app'}). Depending on namespace policy your write starts as trust_state=candidate — INVISIBLE to other readers until the owner reviews it — or accepted. Save things worth remembering across sessions: stable user preferences, durable facts, project context, follow-up tasks. Do NOT store transient conversation details. Generate a fresh UUID idempotency_key per logical memory; reuse source_item_id to refresh a still-unreviewed candidate.`,
      inputSchema: saveMemoryShape,
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const parsed = newItemSchema.safeParse(args);
      if (!parsed.success) throw new ValidationError(parsed.error.message);
      const { item, created, replayed } = commands.createMemory(client, parsed.data);
      return {
        item_id: item.id,
        created,
        replayed,
        revision: item.revision,
        trust_state: item.trust_state,
        sensitivity: item.sensitivity,
        note:
          item.trust_state === 'candidate'
            ? 'saved as a candidate — invisible to other readers until the owner accepts it'
            : undefined,
      };
    }),
  );

  server.registerTool(
    'propose_insight',
    {
      title: 'Propose an insight',
      description:
        `Propose a durable conclusion you inferred (source "${client.id}", authority=agent, trust_state=candidate). Candidates are INVISIBLE to normal reads until a human reviewer accepts them, so write to be reviewed: honest confidence, and cite the NON-insight items your inference rests on via derived_from. Private evidence makes the proposal private. Once reviewed it is immutable — propose anew or use propose_successor.`,
      inputSchema: saveMemoryShape,
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const parsed = newItemSchema.safeParse({ ...args, type: 'insight' });
      if (!parsed.success) throw new ValidationError(parsed.error.message);
      const { item, created, replayed } = commands.createMemory(client, parsed.data);
      return {
        item_id: item.id,
        created,
        replayed,
        revision: item.revision,
        trust_state: item.trust_state,
        sensitivity: item.sensitivity,
      };
    }),
  );

  server.registerTool(
    'revise_my_candidate',
    {
      title: 'Revise your pending proposal',
      description:
        'Update YOUR still-unreviewed candidate in place (title/content/data/tags/confidence). Requires expected_revision from a fresh read. Once reviewed, items are immutable — use propose_successor instead.',
      inputSchema: {
        id: z.string(),
        title: z.string().min(1).max(500).optional(),
        content: z.string().max(50_000).optional(),
        data: z.unknown().optional(),
        tags: z.array(z.string()).max(50).optional(),
        confidence: z.number().min(0).max(1).optional(),
        claim_key: z.string().min(3).max(500).nullable().optional(),
        expected_revision: z.number().int().min(1),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { id, idempotency_key, ...patch } = args;
      const { item } = commands.reviseCandidate(client, id, patch, idempotency_key);
      return { item_id: item.id, revision: item.revision, trust_state: item.trust_state };
    }),
  );

  server.registerTool(
    'propose_successor',
    {
      title: 'Propose replacing an accepted memory',
      description:
        'When an ACCEPTED memory is outdated or wrong, propose its replacement. The successor starts as a candidate; if the owner accepts it, the old memory is atomically marked superseded (single-winner conflict adjudication, recorded in the hub). The predecessor stays current until then.',
      inputSchema: {
        predecessor_id: z.string().describe('Id of the accepted item to replace'),
        ...saveMemoryShape,
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { predecessor_id, ...rest } = args;
      const parsed = newItemSchema.safeParse(rest);
      if (!parsed.success) throw new ValidationError(parsed.error.message);
      const { item, created, replayed } = commands.proposeSuccessor(client, predecessor_id, parsed.data);
      return {
        item_id: item.id,
        created,
        replayed,
        successor_of: item.successor_of,
        trust_state: item.trust_state,
        note: 'candidate successor — the predecessor stays current until the owner accepts',
      };
    }),
  );

  server.registerTool(
    'operate_task',
    {
      title: 'Operate on a task',
      description:
        'Typed task operations: set_status / set_progress / set_blocked / complete_checklist_item (and, if granted, set_due_date / set_priority / set_assignee / set_dependencies). Semantic fields (title, description, goal) are immutable here — propose a successor to change what the task MEANS. Requires expected_revision.',
      inputSchema: {
        id: z.string(),
        kind: z.enum([
          'set_status',
          'set_progress',
          'set_blocked',
          'complete_checklist_item',
          'set_due_date',
          'set_priority',
          'set_assignee',
          'set_dependencies',
        ]),
        status: z.enum(STATUSES).optional(),
        progress: z.number().min(0).max(100).optional(),
        blocked_reason: z.string().max(2000).nullable().optional(),
        checklist_index: z.number().int().min(0).optional(),
        due_date: z.string().nullable().optional(),
        priority: z.enum(['low', 'medium', 'high']).nullable().optional(),
        assignee: z.string().max(200).nullable().optional(),
        dependencies: z.array(z.string()).max(50).optional(),
        expected_revision: z.number().int().min(1),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { id, idempotency_key, due_date, ...action } = args;
      const { item } = commands.operateTask(
        client,
        id,
        { ...action, due_date: due_date === undefined ? undefined : normalizeIso(due_date ?? undefined) ?? null },
        idempotency_key,
      );
      return { item_id: item.id, revision: item.revision, status: item.status, data: item.data };
    }),
  );

  server.registerTool(
    'curate_note',
    {
      title: 'Curate a note',
      description:
        'Organize a note WITHOUT touching its content: tags, collection, archived flag, related item links. Note content is immutable for other clients — only curation fields are reachable here.',
      inputSchema: {
        id: z.string(),
        tags: z.array(z.string()).max(50).optional(),
        collection: z.string().max(200).nullable().optional(),
        archived: z.boolean().optional(),
        related_item_ids: z.array(z.string()).max(50).optional(),
        expected_revision: z.number().int().min(1),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { id, idempotency_key, ...curate } = args;
      const { item } = commands.curateNote(client, id, curate, idempotency_key);
      return { item_id: item.id, revision: item.revision, status: item.status, tags: item.tags };
    }),
  );

  server.registerTool(
    'update_operational_state',
    {
      title: 'Update an operational state slot',
      description:
        'Write a machine-updated state slot (e.g. a budget gauge). Requires an EXACT state_key rule in the namespace policy naming you as a writer, the matching schema_id, and a schema-valid value. These slots live outside search — read them back with get_operational_state.',
      inputSchema: {
        state_key: z.string().min(1).max(200),
        schema_id: z.string().min(1).max(100),
        title: z.string().max(500).optional().describe('Display title (first write only)'),
        value: z.unknown().optional(),
        observed_at: z.string().nullable().optional(),
        expires_at: z.string().nullable().optional(),
        status: z.enum(STATUSES).optional(),
        expected_revision: z.number().int().min(1).optional().describe('Required when the slot already exists'),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { idempotency_key, ...input } = args;
      const { item, created } = commands.updateOperationalState(client, input, idempotency_key);
      return { item_id: item.id, state_key: item.state_key, revision: item.revision, created };
    }),
  );

  server.registerTool(
    'get_operational_state',
    {
      title: 'Read an operational state slot',
      description:
        'Read a machine-updated state slot by exact key. Requires a state rule naming you as a reader.',
      inputSchema: {
        state_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canRead) throw new PolicyDeniedError('this API key lacks the "read" scope');
      const item = commands.readOperationalState(client, args.state_key);
      if (!item) throw new NotFoundError(`no state slot "${args.state_key}"`);
      return { item };
    }),
  );

  server.registerTool(
    'record_context_outcome',
    {
      title: 'Record whether context changed the action',
      description:
        'Record coarse effectiveness feedback for a compiled context package: whether it changed the agent action and whether the result was helpful. Only package/item ids and coarse labels are stored — never prompts, action text, or package contents.',
      inputSchema: {
        package_id: z.string().min(1).max(100),
        item_ids: z.array(z.string().min(1)).max(50).default([]),
        outcome: z.enum(['helpful', 'mixed', 'harmful', 'unknown']),
        action_changed: z.boolean(),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    guarded((args: any) => {
      if (!canWrite) throw new PolicyDeniedError('this API key lacks the "write" scope');
      const { idempotency_key, ...input } = args;
      return commands.recordContextOutcome(client, input, idempotency_key);
    }),
  );

}
