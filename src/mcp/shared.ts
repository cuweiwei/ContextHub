import type { AppDeps } from '../http/server.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ClientAuth } from '../core/types.js';
import {
  AuditUnavailableError,
  IdempotencyConflictError,
  NotFoundError,
  PolicyDeniedError,
  RevisionConflictError,
  SourceItemConflictError,
  ValidationError,
} from '../core/errors.js';

export type McpDeps = Pick<AppDeps, 'commands' | 'clientsRepo'>;

export function jsonResult(payload: unknown) {
  const structuredContent =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { value: payload };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent,
  };
}

export function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
    structuredContent: { error: message },
    isError: true,
  };
}

export function normalizeIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function isDomainError(err: unknown): err is Error {
  return (
    err instanceof ValidationError ||
    err instanceof NotFoundError ||
    err instanceof PolicyDeniedError ||
    err instanceof SourceItemConflictError ||
    err instanceof RevisionConflictError ||
    err instanceof IdempotencyConflictError ||
    err instanceof AuditUnavailableError
  );
}

export type McpRegistrationContext = {
  server: McpServer;
  deps: McpDeps;
  client: ClientAuth;
  canRead: boolean;
  canWrite: boolean;
} & ReturnType<typeof createMcpHelpers>;

export function createMcpHelpers(client: ClientAuth) {
  function guarded<T extends Record<string, unknown>>(
    fn: (args: T) => unknown,
  ): (args: T) => Promise<ReturnType<typeof jsonResult>> {
    return async (args: T) => {
      try {
        return jsonResult(fn(args));
      } catch (err) {
        if (isDomainError(err)) return errorResult(err.message);
        throw err;
      }
    };
  }

  /**
   * include_private is an intent — real authorization is the server-side
   * max_sensitivity ceiling (the repo clamps regardless; this only produces
   * the explanatory note).
   */
  function resolveSensitivity(includePrivate: boolean): { sensitivity: 'normal' | 'all'; note?: string } {
    if (!includePrivate) return { sensitivity: 'normal' };
    if (client.maxSensitivity === 'private') return { sensitivity: 'all' };
    return {
      sensitivity: 'normal',
      note: 'include_private was requested but this client is not authorized for private items',
    };
  }

  return { guarded, resolveSensitivity };
}
