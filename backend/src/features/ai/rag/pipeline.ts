import { randomUUID } from 'node:crypto';
import { AppError } from '../../../common/errors/app-error.js';
import type { AiProvider } from '../shared/ai.type.js';
import { loadDocument } from './1-source-text/document-source.js';
import { listingHash, listingText } from './1-source-text/listing-source.js';
import { chunkText } from './2-chunking/chunker.js';
import { denseVector } from './3-embedding/dense-vector.js';
import { sparseVector } from './3-embedding/sparse-vector.js';
import { cleanupVectors } from './4-vector-store/cleanup.js';
import { configuredVectorStore } from './4-vector-store/qdrant.repository.js';
import * as knowledge from './repositories/knowledge.repository.js';
import * as listings from './repositories/listing.repository.js';
import { RAG_CONFIG } from './rag.config.js';
import type { VectorPoint, VectorStore } from './rag.type.js';

/** Lập chỉ mục khi quản trị viên cập nhật tài liệu. Khi chat, retrieve() chỉ đọc chỉ mục đã công bố. */
export async function indexDocument(actorId: string, id: string, provider: AiProvider, store: VectorStore = configuredVectorStore()) {
  // 1. Đọc đúng phiên bản, chia đoạn và giữ quyền lập chỉ mục cho lần chạy này.
  const document = await loadDocument(id);
  const chunks = chunkText(document.title, document.content);
  if (chunks.length > RAG_CONFIG.chunking.maxChunks) {
    throw new AppError(400, 'KNOWLEDGE_TOO_LARGE', 'Chia tài liệu thành các tài liệu nhỏ hơn trước khi tạo embedding.');
  }

  const lease = await knowledge.beginIndex(id, document.version);
  try {
    const signal = AbortSignal.timeout(RAG_CONFIG.indexing.timeoutMs);
    // 2. Thêm tiêu đề để phân biệt các mục trùng tên khi tìm kiếm. PostgreSQL vẫn lưu đoạn gốc.
    await store.ensureCollection(signal);
    const published = await indexVectors({
      provider, store, signal,
      source: { documentId: id, version: document.version.toISOString(), generation: lease },
      texts: chunks.map((text) => document.title + '\n' + text),
      publish: (pointIds) => {
        const indexedChunks = chunks.map((text, ordinal) => ({ id: pointIds[ordinal], text }));
        return knowledge.publishIndex(actorId, id, document.version, provider.embeddingModel, store.collection, lease, indexedChunks);
      },
      queueUnpublished: (pointIds) => knowledge.queueUnpublished(pointIds, store.collection),
    });
    // 3. Sau khi công bố phiên bản mới, dọn các vector cũ.
    const cleanupPending = await cleanupAfterPublish(store);
    return { ...published, cleanupPending };
  } catch (error) {
    try {
      await knowledge.failIndex(id, lease, error instanceof AppError ? error.code : 'AI_INDEX_FAILED');
    } catch { /* Khi mất kết nối, các vector chưa công bố vẫn bị loại ở bước truy xuất. */ }
    if (error instanceof AppError) throw error;
    throw new AppError(503, 'AI_INDEX_FAILED', 'Chưa lập được chỉ mục tài liệu. Vui lòng thử lại.');
  }
}

/** Dùng chung cho worker và lệnh index thủ công. Chỉ gọi Gemini với tin còn công khai. */
export async function indexListing(id: string, provider: AiProvider, store: VectorStore, signal: AbortSignal, leaseId?: string) {
  // 1. Đọc lại tin khi nhận việc vì người bán có thể đã ẩn hoặc sửa tin.
  const listing = await listings.findPublicListing(id);
  if (!listing) return false;

  // 2. Lưu mã băm để PostgreSQL kiểm tra lại phiên bản khi công bố.
  const sourceHash = listingHash(listing);
  try {
    // 3. Mỗi tin có một điểm. Giá và danh mục dùng để lọc ngay khi tìm trong Qdrant.
    await indexVectors({
      provider, store, signal,
      source: { documentId: id, version: sourceHash, price: Number(listing.price), categoryId: listing.categoryId ?? '' },
      texts: [listingText(listing)],
      // Sau khi ghi Qdrant, kiểm tra lại nội dung và quyền hiển thị trước khi cho chatbot dùng tin.
      publish: ([pointId]) => listings.publishIndex(id, pointId, sourceHash, provider.embeddingModel, store.collection, leaseId),
      queueUnpublished: ([pointId]) => listings.queueUnpublishedPoint(pointId, store.collection),
    });
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'LISTING_CHANGED') return false;
    throw error;
  }
}

/** Tin đăng truyền một đoạn, tài liệu truyền nhiều đoạn. Bên gọi chuẩn bị collection một lần cho cả lô. */
async function indexVectors<T>(input: IndexInput<T>): Promise<T> {
  const { provider, store, signal, source, texts } = input;
  const points: VectorPoint[] = [];
  for (const [ordinal, text] of texts.entries()) {
    // 1. Gemini tạo vector ngữ nghĩa, backend tạo vector từ khóa từ cùng một đoạn.
    const vector = await denseVector(provider, text, signal);
    const id = randomUUID();
    // Các đoạn tài liệu dùng chung mã lượt index. Mỗi tin chỉ có một điểm nên dùng luôn ID của điểm.
    const generation = 'generation' in source ? source.generation : id;
    points.push({
      id, vector, lexical: sparseVector(text),
      payload: { ...source, generation, ordinal, model: provider.embeddingModel },
    });
  }

  const pointIds = points.map((point) => point.id);
  try {
    // 2. Ghi đủ các điểm vào Qdrant rồi mới gọi hàm công bố trên PostgreSQL của từng loại.
    await store.upsert(points, signal);
    // Chờ publish hoàn tất để cả lỗi ghi PostgreSQL cũng đi qua catch bên dưới.
    return await input.publish(pointIds);
  } catch (error) {
    // 3. Nếu mất phản hồi sau khi ghi, repository kiểm tra lại và chỉ xếp hàng xóa điểm chưa công bố.
    await input.queueUnpublished(pointIds);
    throw error;
  }
}

/** Chỉ mục mới đã dùng được. Nếu chưa dọn xong, lượt dọn tiếp theo sẽ thử lại. */
async function cleanupAfterPublish(store: VectorStore) {
  try {
    const { remaining } = await cleanupVectors(store);
    return remaining > 0;
  } catch {
    return true;
  }
}

type VectorSource =
  | { documentId: string; version: string; generation: string }
  | { documentId: string; version: string; price: number; categoryId: string };

type IndexInput<T> = {
  provider: AiProvider;
  store: VectorStore;
  signal: AbortSignal;
  source: VectorSource;
  texts: string[];
  publish: (pointIds: string[]) => Promise<T>;
  queueUnpublished: (pointIds: string[]) => Promise<void>;
};
