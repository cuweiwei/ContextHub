import type { DB } from '../db/connection.js';
import type { RadarPublicationAction } from './radar-publications.js';

export type RadarPublicationStatus = 'candidate' | 'accepted' | 'rejected' | 'withdrawn' | 'failed' | 'stale';
export type RadarHubWithdrawalStatus = 'not_requested' | 'applied' | 'stale' | 'not_found';
export type RadarPublicationRow = {
  id: string;
  namespace: string;
  publisher_id: string;
  insight_id: string;
  insight_revision: number;
  action: RadarPublicationAction;
  operation_key: string;
  payload_hash: string;
  hub_content_hash: string | null;
  hub_item_id: string | null;
  hub_item_revision: number | null;
  status: RadarPublicationStatus;
  hub_withdrawal_status: RadarHubWithdrawalStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type RadarInsightHeadRow = {
  current_revision: number;
  state: 'active' | 'withdrawn';
  hub_item_id: string | null;
  hub_item_revision: number | null;
  head_publication_id: string | null;
};

type ReceiptIdentity = {
  publisherId: string;
  insightId: string;
  revision: number;
  action: RadarPublicationAction;
};

type PublicationInsert = ReceiptIdentity & {
  id: string;
  namespace: string;
  operationKey: string;
  payloadHash: string;
  hubContentHash: string | null;
  hubItemId: string | null;
  hubItemRevision: number | null;
  status: RadarPublicationStatus;
  hubWithdrawalStatus: RadarHubWithdrawalStatus;
  createdAt: string;
  updatedAt: string;
};

export type RadarPublicationListScope =
  | { kind: 'publisher'; namespace: string; publisherId: string }
  | { kind: 'admin'; publisherId?: string };

/** Persistence-only access to Radar receipt and revision-head tables. */
export function createRadarPublicationsRepo(db: DB) {
  function getReceipt(identity: ReceiptIdentity): RadarPublicationRow | undefined {
    return db.prepare(
      `SELECT * FROM radar_publications
       WHERE publisher_id = ? AND insight_id = ? AND insight_revision = ? AND action = ?`,
    ).get(identity.publisherId, identity.insightId, identity.revision, identity.action) as RadarPublicationRow | undefined;
  }

  function getHead(namespace: string, publisherId: string, insightId: string): RadarInsightHeadRow | undefined {
    return db.prepare(
      `SELECT current_revision, state, hub_item_id, hub_item_revision, head_publication_id
       FROM radar_insight_heads WHERE namespace = ? AND publisher_id = ? AND insight_id = ?`,
    ).get(namespace, publisherId, insightId) as RadarInsightHeadRow | undefined;
  }

  function insertReceipt(input: PublicationInsert): RadarPublicationRow {
    db.prepare(
      `INSERT INTO radar_publications
       (id, namespace, publisher_id, insight_id, insight_revision, action, operation_key,
        payload_hash, hub_content_hash, hub_item_id, hub_item_revision, status,
        hub_withdrawal_status, error_code, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    ).run(
      input.id, input.namespace, input.publisherId, input.insightId, input.revision,
      input.action, input.operationKey, input.payloadHash, input.hubContentHash,
      input.hubItemId, input.hubItemRevision, input.status, input.hubWithdrawalStatus,
      input.createdAt, input.updatedAt,
    );
    return db.prepare('SELECT * FROM radar_publications WHERE id = ?').get(input.id) as RadarPublicationRow;
  }

  function upsertHead(input: {
    namespace: string;
    publisherId: string;
    insightId: string;
    revision: number;
    state: 'active' | 'withdrawn';
    hubItemId: string | null;
    hubItemRevision: number | null;
    publicationId: string;
    updatedAt: string;
  }): void {
    db.prepare(
      `INSERT INTO radar_insight_heads
       (namespace, publisher_id, insight_id, current_revision, state, hub_item_id,
        hub_item_revision, head_publication_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace, publisher_id, insight_id) DO UPDATE SET
         current_revision = excluded.current_revision, state = excluded.state,
         hub_item_id = excluded.hub_item_id, hub_item_revision = excluded.hub_item_revision,
         head_publication_id = excluded.head_publication_id, updated_at = excluded.updated_at
       WHERE excluded.current_revision >= radar_insight_heads.current_revision`,
    ).run(
      input.namespace, input.publisherId, input.insightId, input.revision, input.state,
      input.hubItemId, input.hubItemRevision, input.publicationId, input.updatedAt,
    );
  }

  function updateReviewedPublication(itemId: string, status: 'accepted' | 'rejected' | 'withdrawn', itemRevision: number, updatedAt: string): void {
    db.prepare(
      `UPDATE radar_publications
       SET status = ?, hub_item_revision = ?, updated_at = ?
       WHERE hub_item_id = ? AND status IN ('candidate', 'accepted', 'rejected')`,
    ).run(status, itemRevision, updatedAt, itemId);
  }

  function list(input: {
    scope: RadarPublicationListScope;
    insightId?: string;
    limit: number;
  }): RadarPublicationRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (input.scope.kind === 'publisher') {
      where.push('namespace = ?', 'publisher_id = ?');
      params.push(input.scope.namespace, input.scope.publisherId);
    } else if (input.scope.publisherId) {
      where.push('publisher_id = ?');
      params.push(input.scope.publisherId);
    }
    if (input.insightId) {
      where.push('insight_id = ?');
      params.push(input.insightId);
    }
    return db.prepare(
      `SELECT * FROM radar_publications ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...params, input.limit) as RadarPublicationRow[];
  }

  return { getReceipt, getHead, insertReceipt, upsertHead, updateReviewedPublication, list };
}

export type RadarPublicationsRepo = ReturnType<typeof createRadarPublicationsRepo>;
