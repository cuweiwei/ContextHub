import type { DB } from '../db/connection.js';
import { canonicalEntities, canonicalTags } from './canonical.js';
import { segmentCjk } from './cjk.js';
import type { LocalEmbeddingProvider } from './local-embedding.js';
import type { ContextItem, StateKind } from './types.js';

type IndexedItem = Pick<ContextItem, 'id' | 'title' | 'content' | 'tags' | 'entities' | 'state_kind'>;

/** Pack positive vector dimensions into a little-endian bitset. */
export function binaryQuantize(vector: Float32Array): Buffer {
  const packed = Buffer.alloc(Math.ceil(vector.length / 8));
  for (let index = 0; index < vector.length; index += 1) {
    const byteIndex = index >> 3;
    if (vector[index]! > 0) packed[byteIndex] = (packed[byteIndex] ?? 0) | (1 << (index & 7));
  }
  return packed;
}

export interface RetrievalProjectionStatus {
  vector_extension_version: string;
  embedding_model: string;
  dimensions: number;
  authoritative_items: number;
  indexed_items: number;
  missing_items: number;
  ready: boolean;
}

/** Maintains disposable retrieval indexes; context_items remains authoritative. */
export function createItemRetrievalProjections(db: DB, embeddingProvider: LocalEmbeddingProvider) {
  const selectRowid = db.prepare('SELECT rowid FROM context_items WHERE id = ?');
  const ftsInsert = db.prepare('INSERT INTO items_fts (rowid, title, content, tags) VALUES (?, ?, ?, ?)');
  const ftsDelete = db.prepare('DELETE FROM items_fts WHERE rowid = ?');
  const facetDelete = db.prepare('DELETE FROM item_tag_index WHERE item_id = ?');
  const entityDelete = db.prepare('DELETE FROM item_entity_index WHERE item_id = ?');
  const entityTermDelete = db.prepare('DELETE FROM item_entity_term_index WHERE item_id = ?');
  const facetInsert = db.prepare('INSERT OR IGNORE INTO item_tag_index (item_id, tag) VALUES (?, ?)');
  const entityInsert = db.prepare('INSERT OR IGNORE INTO item_entity_index (item_id, entity) VALUES (?, ?)');
  const entityTermInsert = db.prepare('INSERT OR IGNORE INTO item_entity_term_index (item_id, term) VALUES (?, ?)');
  const embeddingUpsert = db.prepare(`
    INSERT INTO item_embeddings (item_id, model, dimensions, content_hash, embedding, binary_embedding, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET
      model = excluded.model,
      dimensions = excluded.dimensions,
      content_hash = excluded.content_hash,
      embedding = excluded.embedding,
      binary_embedding = excluded.binary_embedding,
      updated_at = excluded.updated_at
  `);
  const embeddingDelete = db.prepare('DELETE FROM item_embeddings WHERE item_id = ?');

  function indexItem(rowid: number | bigint, item: IndexedItem): void {
    facetDelete.run(item.id);
    entityDelete.run(item.id);
    entityTermDelete.run(item.id);
    // Operational state slots never enter the general read surfaces.
    if (item.state_kind === 'operational') {
      embeddingDelete.run(item.id);
      return;
    }
    const tags = canonicalTags(item.tags);
    const entities = canonicalEntities(item.entities);
    for (const tag of tags) facetInsert.run(item.id, tag);
    for (const entity of entities) {
      entityInsert.run(item.id, entity);
      const terms = [entity, ...(entity.match(/[\p{L}\p{N}_-]+/gu) ?? [])];
      for (const term of new Set(terms)) entityTermInsert.run(item.id, term);
    }
    ftsInsert.run(rowid, segmentCjk(item.title), segmentCjk(item.content), segmentCjk(tags.join(' ')));
    const vector = embeddingProvider.embedItem(item);
    if (vector.length !== embeddingProvider.dimensions) {
      throw new Error(
        `embedding provider ${embeddingProvider.model} returned ${vector.length} dimensions; expected ${embeddingProvider.dimensions}`,
      );
    }
    embeddingUpsert.run(
      item.id,
      embeddingProvider.model,
      embeddingProvider.dimensions,
      embeddingProvider.contentHash(item),
      Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
      binaryQuantize(vector),
      new Date().toISOString(),
    );
  }

  function reindexItem(id: string, item: IndexedItem): void {
    const rid = (selectRowid.get(id) as { rowid: number }).rowid;
    ftsDelete.run(rid);
    indexItem(rid, item);
  }

  /** Keep the historical soft-delete behavior, including term rows on the soft-deleted item. */
  function removeItem(id: string): void {
    const rowid = (selectRowid.get(id) as { rowid: number }).rowid;
    ftsDelete.run(rowid);
    embeddingDelete.run(id);
    facetDelete.run(id);
    entityDelete.run(id);
  }

  function rebuild(): { indexed: number; vectorIndexed: number } {
    db.exec('DELETE FROM items_fts');
    db.exec('DELETE FROM item_embeddings');
    db.exec('DELETE FROM item_tag_index');
    db.exec('DELETE FROM item_entity_index');
    db.exec('DELETE FROM item_entity_term_index');
    const rows = db.prepare(
      `SELECT rowid, id, title, content, tags, entities, state_kind FROM context_items
       WHERE deleted = 0 AND (state_kind IS NULL OR state_kind != 'operational')`,
    ).all() as Array<{
      rowid: number;
      id: string;
      title: string;
      content: string;
      tags: string;
      entities: string;
      state_kind: StateKind | null;
    }>;
    for (const row of rows) {
      indexItem(row.rowid, {
        ...row,
        tags: JSON.parse(row.tags) as string[],
        entities: JSON.parse(row.entities) as string[],
      });
    }
    return { indexed: rows.length, vectorIndexed: rows.length };
  }

  function status(): RetrievalProjectionStatus {
    const authoritative = db.prepare(
      `SELECT COUNT(*) AS n FROM context_items
       WHERE deleted = 0 AND (state_kind IS NULL OR state_kind != 'operational')`,
    ).get() as { n: number };
    const indexed = db.prepare(
      `SELECT COUNT(*) AS n
       FROM item_embeddings e JOIN context_items i ON i.id = e.item_id
       WHERE i.deleted = 0
         AND (i.state_kind IS NULL OR i.state_kind != 'operational')
         AND e.model = ? AND e.dimensions = ? AND e.binary_embedding IS NOT NULL`,
    ).get(embeddingProvider.model, embeddingProvider.dimensions) as { n: number };
    const version = db.prepare('SELECT vec_version() AS version').get() as { version: string };
    const missing = Math.max(0, authoritative.n - indexed.n);
    return {
      vector_extension_version: version.version,
      embedding_model: embeddingProvider.model,
      dimensions: embeddingProvider.dimensions,
      authoritative_items: authoritative.n,
      indexed_items: indexed.n,
      missing_items: missing,
      ready: missing === 0,
    };
  }

  return { indexItem, reindexItem, removeItem, rebuild, status };
}
