import type { AiProvider, Source } from '../../../shared/ai.type.js';
import { validChunks } from '../../repositories/rag.repository.js';
import { configuredVectorStore } from '../../repositories/qdrant.repository.js';
import type { VectorStore } from '../../rag.type.js';
import { AppError } from '../../../../../common/errors/app-error.js';
import { lexicalVector } from '../lexical.service.js';
import { readChunk } from './chunking.service.js';
import { RAG_CONFIG } from '../../rag.config.js';

const { search, ranking } = RAG_CONFIG;

/** Tool search_knowledge gọi hàm này để lấy các đoạn tài liệu làm căn cứ trả lời. */
export async function retrieve(query: string, provider: AiProvider, signal: AbortSignal, store: VectorStore = configuredVectorStore()) {
  // 1. Tìm theo nghĩa và từ khóa. Qdrant trả về ID và điểm khớp của từng đoạn.
  const vector = await provider.embed(query, signal);
  const matchesKeywords = keywordMatch(query);
  let hasCurrentChunk = false;
  const candidates: Array<Awaited<ReturnType<typeof validChunks>>[number] & { score: number }> = [];
  for (let offset = 0; offset < search.candidates; offset += search.pageSize) {
    const hits = await store.search(vector, provider.embeddingModel, offset, signal, query, { checkRelevance: true });
    const byId = new Map(hits.map(hit => [hit.id, hit]));
    // 2. PostgreSQL chỉ trả nội dung còn hiệu lực và đúng phiên bản. Lọc tiếp theo độ liên quan.
    const rows = await validChunks(hits.map((hit) => hit.id), provider.embeddingModel, store.collection);
    for (const row of rows) {
      hasCurrentChunk = true;
      const hit = byId.get(row.id)!;
      if (!hit.semanticMatch && !matchesKeywords(row.document.title + '\n' + row.text)) continue;
      candidates.push({ ...row, score: hit.score });
    }
    // 3. Khi đủ ứng viên hoặc hết trang, chọn Top K và gắn nguồn.
    if (candidates.length >= ranking.knowledgeCandidates || hits.length < search.pageSize) return buildContext(rankChunks(candidates));
  }
  if (hasCurrentChunk) return buildContext(rankChunks(candidates));
  throw new AppError(503, 'QDRANT_STALE_INDEX', 'Chỉ mục cần dọn dữ liệu cũ và đồng bộ lại.');
}

/** Giữ cả những đoạn khớp từ khóa mạnh, chẳng hạn mã lỗi trong hướng dẫn. */
export function keywordMatch(query: string) {
  const terms = lexicalVector(query).indices;
  return (text: string) => {
    if (!terms.length) return false;
    const words = new Set(lexicalVector(text).indices);
    const matches = terms.filter(term => words.has(term)).length;
    return matches >= Math.ceil(terms.length * ranking.keywordMatchThreshold);
  };
}

/** Loại ID trùng rồi sắp xếp theo điểm RRF do Qdrant trả về. */
export function rankChunks<T extends { id: string; score: number }>(chunks: T[]): T[] {
  const unique = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  return [...unique.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, ranking.topK);
}

/** Lấy tên tài liệu, đề mục và nội dung từ bản ghi đã kiểm tra để chatbot trích nguồn. */
export function buildContext(chunks: Array<{ id: string; documentId: string; document: { title: string }; text: string }>): Source[] {
  return chunks.map((chunk) => {
    const { heading, body } = readChunk(chunk.text);
    return { id: chunk.id, documentId: chunk.documentId, title: chunk.document.title, ...(heading ? { section: heading } : {}), text: body };
  });
}
