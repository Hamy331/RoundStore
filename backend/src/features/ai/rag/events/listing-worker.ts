import { AppError } from '../../../../common/errors/app-error.js';
import type { AiProvider } from '../../shared/ai.type.js';
import type { VectorStore } from '../rag.type.js';
import { indexListing } from '../pipeline.js';
import { cleanupVectors } from '../4-vector-store/cleanup.js';
import { RAG_CONFIG } from '../rag.config.js';
import { listingVectorStore } from '../4-vector-store/listing-vector.repository.js';
import * as repository from '../repositories/listing.repository.js';
import * as queue from '../repositories/listing-task.repository.js';

/** Chạy một lần lúc khởi động, kể cả khi backend đã tắt trong lúc tin được duyệt. */
export async function recoverListingIndex(provider: AiProvider, store: VectorStore) {
  await repository.retireHidden();
  await repository.enqueueMissing(provider.embeddingModel, store.collection);
}

/** Worker nhận từng tin, xử lý bên ngoài giao dịch duyệt. Lỗi một tin vẫn cho tin khác chạy. */
export async function processIndexBatch(provider: AiProvider, store: VectorStore) {
  let ready = false;
  for (let i = 0; i < RAG_CONFIG.indexing.batchSize; i++) {
    // 1. Nhận một tin đến hạn. Nếu hàng đợi trống thì không gọi Gemini.
    const task = await queue.claimNext();
    if (!task) break;
    try {
      const signal = AbortSignal.timeout(RAG_CONFIG.indexing.timeoutMs);
      // 2. Chỉ chuẩn bị collection một lần cho cả đợt.
      if (!ready) {
        await store.ensureCollection(signal);
        ready = true;
      }
      // 3. Qua pipeline.ts để tạo vector. Khi công bố thành công, PostgreSQL xóa task cùng giao dịch.
      const published = await indexListing(task.listingId, provider, store, signal, task.leaseId);
      // Tin đã ẩn hoặc đổi phiên bản thì chỉ bỏ task cũ.
      if (!published) await queue.discardTask(task);
    } catch (error) {
      await queue.retryTask(task);
      console.warn('[ai:listings:index]', task.listingId, error instanceof AppError ? error.code : 'INDEX_FAILED');
    }
  }
  // 4. Dọn vector cũ và trả thời gian chờ cho listener. null nghĩa là không còn việc.
  const { remaining } = await cleanupVectors(store);
  return remaining ? 0 : queue.nextDelayMs();
}

/** Lệnh npm run ai:listings:index dùng khi cần đồng bộ thủ công, kể cả tin đã hết lượt retry. */
export async function syncListingIndex(provider: AiProvider, store: VectorStore = listingVectorStore()) {
  const signal = AbortSignal.timeout(RAG_CONFIG.indexing.timeoutMs);
  await store.ensureCollection(signal);
  await repository.retireHidden();
  await cleanupVectors(store);
  const ids = await repository.pendingListings(provider.embeddingModel, store.collection, RAG_CONFIG.indexing.batchSize);
  let indexed = 0;
  for (const { id } of ids) {
    if (await indexListing(id, provider, store, signal)) indexed++;
  }
  await cleanupVectors(store);
  return { indexed, scanned: ids.length, collection: store.collection };
}
