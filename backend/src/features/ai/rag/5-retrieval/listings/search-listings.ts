import { toListingDto, type ListingRecord } from '../../../../listings/listing.dto.js';
import type { VectorStore } from '../../rag.type.js';
import type { AiProvider } from '../../../shared/ai.type.js';
import { RAG_CONFIG } from '../../rag.config.js';
import { listingVectorStore } from '../../4-vector-store/listing-vector.repository.js';
import * as repository from '../../repositories/listing.repository.js';
import type { ListingSearchInput } from '../../repositories/listing.repository.js';
import { listingHash } from '../../1-source-text/listing-source.js';
import { denseVector } from '../../3-embedding/dense-vector.js';
import { listingMatch, prepareMatch } from './listing-match.js';

export type FoundListing = ReturnType<typeof toListingDto> & { match: 'exact' | 'related' };
type Matches = { exact: ListingRecord[]; related: ListingRecord[] };
const { search, ranking } = RAG_CONFIG;

/** Tool search_listings gọi hàm này. Trả về tối đa topK tin để chat-tools.ts tạo thẻ sản phẩm. */
export async function searchListings(input: ListingSearchInput, provider: AiProvider, signal: AbortSignal, store?: VectorStore): Promise<FoundListing[]> {
  // 1. Chỉ có bộ lọc thì đọc SQL trực tiếp. Không gửi chuỗi rỗng cho Gemini.
  if (!input.q.trim()) return keywordListings(input);
  const criteria = await prepareMatch(input);
  store ??= listingVectorStore();

  // 2. Gemini nhận tên món kèm nhu cầu. Nhánh từ khóa trong Qdrant chỉ dùng tên món.
  const text = [input.q, input.context].filter(Boolean).join(' — ');
  const vector = await denseVector(provider, text, signal);
  const filters = {
    minPrice: input.minPrice ? Number(input.minPrice) : undefined,
    maxPrice: input.maxPrice ? Number(input.maxPrice) : undefined,
    categoryId: input.categoryId,
  };

  const matches: Matches = { exact: [], related: [] };
  for (let offset = 0; offset < search.candidates; offset += search.pageSize) {
    // 3. Qdrant trả ID theo thứ hạng RRF. PostgreSQL kiểm tra người bán, trạng thái và bộ lọc.
    const hits = await store.search(vector, provider.embeddingModel, offset, signal, input.q, filters);
    const ids = hits.map(hit => hit.id);
    const rows = await repository.findCurrentCandidates(ids, provider.embeddingModel, store.collection, input);
    const byPoint = new Map(rows.map(row => [row.pointId, row]));

    // 4. Duyệt theo thứ tự Qdrant vì SQL có thể trả về thứ tự khác. Bỏ tin đã đổi nội dung.
    for (const hit of hits) {
      const row = byPoint.get(hit.id);
      if (!row || listingHash(row.listing) !== row.sourceHash) continue;
      const match = listingMatch(row.listing, criteria);
      if (match) matches[match].push(row.listing);
    }

    // Đủ tin liên quan vẫn phải tìm tiếp nếu còn trang và chưa đủ tin khớp chính xác.
    if (matches.exact.length >= ranking.topK || hits.length < search.pageSize) break;
  }
  return selectTopListings(matches);
}

/** 5. Ưu tiên exact, giữ nguyên thứ tự trong từng nhóm rồi mới lấy Top K (mặc định 5). */
function selectTopListings({ exact, related }: Matches): FoundListing[] {
  const top = [...exact, ...related].slice(0, ranking.topK);
  return top.map((row, index) => ({
    ...toListingDto(row),
    match: index < exact.length ? 'exact' : 'related',
  }));
}

/** Nhánh SQL khi chỉ có bộ lọc hoặc Gemini bị giới hạn. SQL trả tin mới nhất trước. */
export async function keywordListings(input: ListingSearchInput): Promise<FoundListing[]> {
  const criteria = await prepareMatch(input);
  const rows = await repository.browse(input);
  const matches: Matches = { exact: [], related: [] };
  for (const row of rows) {
    const match = listingMatch(row, criteria);
    if (match) matches[match].push(row);
  }
  return selectTopListings(matches);
}
