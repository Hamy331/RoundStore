import { AppError } from '../../../../../common/errors/app-error.js';
import { randomUUID } from 'node:crypto';
import type { AiProvider } from '../../../shared/ai.type.js';
import * as repository from '../../repositories/rag.repository.js';
import { configuredVectorStore } from '../../repositories/qdrant.repository.js';
import type { VectorPoint, VectorStore } from '../../rag.type.js';
import { RAG_CONFIG } from '../../rag.config.js';
import { chunkText } from './chunking.service.js';
import { cleanupVectors } from '../cleanup.service.js';
import { lexicalVector } from '../lexical.service.js';

/** Lập chỉ mục khi quản trị viên cập nhật tài liệu. Khi chat, retrieve() chỉ đọc chỉ mục đã công bố. */
export async function indexDocument(actorId: string, id: string, provider: AiProvider, store: VectorStore = configuredVectorStore()) {
  // 1. Đọc đúng phiên bản, chia đoạn và giữ quyền lập chỉ mục cho lần chạy này.
  const document = await ingestDocument(id);
  const chunks = chunkText(document.title, document.content);
  if (chunks.length > RAG_CONFIG.chunking.maxChunks) throw new AppError(400, 'KNOWLEDGE_TOO_LARGE', 'Chia tài liệu thành các tài liệu nhỏ hơn trước khi tạo embedding.');
  const lease = await repository.beginIndex(id, document.version);
  let points: VectorPoint[] = [];
  try {
    const signal = AbortSignal.timeout(RAG_CONFIG.indexing.timeoutMs);
    // 2. Mỗi đoạn có một vector ngữ nghĩa và một vector từ khóa trong Qdrant.
    await store.ensureCollection(signal);
    const rows = await embedChunks(document.title, chunks, provider, signal);
    points = rows.map((row, ordinal) => ({ id: randomUUID(), vector: row.embedding, lexical: lexicalVector(document.title + '\n' + row.text),
      payload: { documentId: id, generation: lease, model: provider.embeddingModel, version: document.version.toISOString(), ordinal },
    }));
    await store.upsert(points, signal);
    // 3. Chỉ công bố phiên bản mới trong PostgreSQL khi Qdrant đã ghi đủ các đoạn.
    const published = await repository.publishIndex(actorId, id, document.version, provider.embeddingModel, store.collection, lease,
      rows.map((row, ordinal) => ({ id: points[ordinal].id, text: row.text })));
    try {
      const cleanup = await cleanupVectors(store);
      return { ...published, cleanupPending: cleanup.remaining > 0 };
    } catch {
      // Nếu dọn vector cũ thất bại, lần chạy sau sẽ thử lại. Chỉ mục mới vẫn dùng được.
      return { ...published, cleanupPending: true };
    }
  } catch (error) {
    try {
      // Chỉ đưa vào hàng đợi xóa những vector chưa được PostgreSQL công bố.
      await repository.queueUnpublished(points.map((point) => point.id), store.collection);
      await repository.failIndex(id, lease, error instanceof AppError ? error.code : 'AI_INDEX_FAILED');
    } catch { /* Khi mất kết nối, các vector chưa công bố vẫn bị loại ở bước truy xuất. */ }
    if (error instanceof AppError) throw error;
    throw new AppError(503, 'AI_INDEX_FAILED', 'Chưa lập được chỉ mục tài liệu. Vui lòng thử lại.');
  }
}

async function ingestDocument(id: string) {
  const document = await repository.findDocument(id);
  if (!document) throw new AppError(404, 'KNOWLEDGE_NOT_READY', 'Tài liệu phải đang bật và đã được lập chỉ mục nội dung.');
  return { id: document.id, version: document.updatedAt, title: document.title, content: document.content };
}

/** Tạo vector lần lượt, kèm tên tài liệu để phân biệt các mục trùng tên. */
async function embedChunks(title: string, texts: string[], provider: AiProvider, signal: AbortSignal) {
  const rows: Array<{ text: string; embedding: number[] }> = [];
  for (const text of texts) {
    signal.throwIfAborted();
    rows.push({ text, embedding: await provider.embed(title + '\n' + text, signal) });
  }
  return rows;
}
