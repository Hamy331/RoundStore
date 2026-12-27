import { configuredVectorStore } from './qdrant.repository.js';
import * as repository from '../repositories/knowledge.repository.js';
import type { VectorStore } from '../rag.type.js';
import { RAG_CONFIG } from '../rag.config.js';

/** Chỉ xóa yêu cầu trong PostgreSQL sau khi Qdrant xác nhận. Có thể thử lại nếu mất kết nối. */
export async function cleanupVectors(store: VectorStore = configuredVectorStore()) {
  await repository.retireStale(store.collection);
  const pending = await repository.pendingDeletions(store.collection);
  const ids = pending.map((row) => row.pointId);
  await store.remove(ids, AbortSignal.timeout(RAG_CONFIG.cleanup.timeoutMs));
  await repository.completeDeletions(store.collection, ids);
  return { deleted: ids.length, remaining: await repository.remainingDeletions(store.collection) };
}
