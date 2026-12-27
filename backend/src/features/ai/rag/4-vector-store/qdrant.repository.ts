import { z } from 'zod';
import { AppError } from '../../../../common/errors/app-error.js';
import type { VectorFilters, VectorHit, VectorPoint, VectorStore } from '../rag.type.js';
import { sparseVector, LEXICAL_VECTOR } from '../3-embedding/sparse-vector.js';
import { RAG_CONFIG } from '../rag.config.js';

const { embedding, search } = RAG_CONFIG;

const searchResult = z.object({ points: z.array(z.object({ id: z.string().uuid(), score: z.number().finite() })) });

export function qdrantConfig(env: NodeJS.ProcessEnv = process.env) {
  let endpoint: URL;
  try { endpoint = new URL(env.QDRANT_URL ?? ''); } catch {
    throw new AppError(503, 'QDRANT_NOT_CONFIGURED', 'Chưa cấu hình Qdrant Cloud.');
  }
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.cloud.qdrant.io') ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !['', '/'].includes(endpoint.pathname)) {
    throw new AppError(503, 'QDRANT_CONFIG_INVALID', 'QDRANT_URL phải là HTTPS Cluster Endpoint của Qdrant Cloud.');
  }
  const key = env.QDRANT_API_KEY?.trim(), collection = env.QDRANT_COLLECTION?.trim();
  if (!key || !collection || !/^[a-zA-Z0-9_-]{1,100}$/.test(collection)) {
    throw new AppError(503, 'QDRANT_NOT_CONFIGURED', 'Cần QDRANT_API_KEY và tên QDRANT_COLLECTION hợp lệ.');
  }
  // Qdrant Cloud REST defaults to 6333 when users copy a hostname without a port.
  if (!endpoint.port) endpoint.port = '6333';
  return { endpoint: endpoint.origin, key, collection };
}

/** Qdrant lưu hai loại vector trên cùng một điểm. Mỗi kho dữ liệu có collection riêng. */
export class QdrantStore implements VectorStore {
  readonly collection: string;
  private readonly base: string;
  constructor(private readonly config: ReturnType<typeof qdrantConfig>, private readonly fetcher: typeof fetch = fetch) {
    this.collection = config.collection;
    this.base = `${config.endpoint}/collections/${encodeURIComponent(config.collection)}`;
  }

  // Index bước 1. Kiểm tra collection, số chiều, Cosine và IDF.
  async ensureCollection(signal: AbortSignal) {
    let info = await this.request('GET', '', undefined, signal, true);
    if (!info) {
      // Concurrent initializers may both see 404. Re-read after either create wins.
      try { await this.request('PUT', '', { vectors: { size: embedding.dimensions, distance: embedding.distance }, sparse_vectors: { [LEXICAL_VECTOR]: { modifier: 'idf' } } }, signal); }
      catch (error) {
        info = await this.request('GET', '', undefined, signal, true);
        if (!info) throw error;
      }
      info ??= await this.request('GET', '', undefined, signal);
    }
    const vectors = z.object({ size: z.literal(embedding.dimensions), distance: z.literal(embedding.distance) });
    if (!vectors.safeParse(info?.result?.config?.params?.vectors).success) {
      throw new AppError(503, 'QDRANT_COLLECTION_MISMATCH', `Collection phải dùng vector ${embedding.dimensions} chiều và ${embedding.distance}. Hãy chọn collection riêng cho Restore.`);
    }
    if (info.result.config.params.sparse_vectors?.[LEXICAL_VECTOR]?.modifier !== 'idf') {
      // Additive upgrade: retains the existing dense vector and every point.
      try { await this.request('PUT', `/vectors/${LEXICAL_VECTOR}`, { sparse: { modifier: 'idf' } }, signal); }
      catch (error) {
        // Another document indexer may have added the vector after our initial GET.
        const concurrent = await this.request('GET', '', undefined, signal);
        if (concurrent?.result?.config?.params?.sparse_vectors?.[LEXICAL_VECTOR]?.modifier !== 'idf') throw error;
      }
      const updated = await this.request('GET', '', undefined, signal);
      if (updated?.result?.config?.params?.sparse_vectors?.[LEXICAL_VECTOR]?.modifier !== 'idf') {
        throw new AppError(503, 'QDRANT_COLLECTION_MISMATCH', 'Collection chưa có chỉ mục từ khóa lexical_v1/IDF.');
      }
    }
    for (const field of ['model', 'documentId', 'generation']) {
      await this.request('PUT', '/index?wait=true', { field_name: field, field_schema: 'keyword' }, signal);
    }
  }

  // Index bước 2. Chờ Qdrant xác nhận trước khi pipeline công bố các ID trong PostgreSQL.
  async upsert(points: VectorPoint[], signal: AbortSignal) {
    if (!points.length) return;
    if (points.some((point) => point.vector.length !== embedding.dimensions || point.vector.some((v) => !Number.isFinite(v)))) {
      throw new AppError(503, 'AI_EMBEDDING_INVALID', 'Vector tài liệu không hợp lệ.');
    }
    const result = await this.request('PUT', '/points?wait=true&ordering=strong', {
      points: points.map(({ vector, lexical, ...point }) => ({ ...point, vector: { '': vector, [LEXICAL_VECTOR]: lexical } })),
    }, signal);
    if (result?.result?.status !== 'completed') throw new AppError(503, 'QDRANT_WRITE_PENDING', 'Qdrant chưa xác nhận lưu chỉ mục. Hãy thử lại.');
  }

  // Khi chat, search-documents.ts và search-listings.ts đều vào đây.
  async search(vector: number[], model: string, offset: number, signal: AbortSignal, query: string, filters: VectorFilters = {}): Promise<VectorHit[]> {
    // 1. Chỉ tìm trên đúng model và trong phạm vi giá, danh mục nếu có.
    const must: unknown[] = [{ key: 'model', match: { value: model } }];
    if (filters.minPrice !== undefined || filters.maxPrice !== undefined) must.push({ key: 'price', range: { gte: filters.minPrice, lte: filters.maxPrice } });
    if (filters.categoryId) must.push({ key: 'categoryId', match: { value: filters.categoryId } });
    const filter = { must };

    const lexical = sparseVector(query);
    // 2. Qdrant xếp hạng theo cosine và TF-IDF riêng. Hai nhánh dùng cùng giới hạn ứng viên.
    const denseQuery = { query: vector, filter, limit: search.candidates, score_threshold: search.denseThreshold };
    const sparseQuery = { query: lexical, using: LEXICAL_VECTOR, filter, limit: search.candidates, score_threshold: search.sparseThreshold };
    const prefetch = lexical.indices.length ? [denseQuery, sparseQuery] : [denseQuery];

    // 3. RRF gộp theo thứ hạng ở từng nhánh. Điểm sau khi gộp không còn là điểm cosine.
    const hybrid = {
      prefetch, query: { fusion: search.fusion }, filter,
      limit: Math.min(search.pageSize, search.candidates - offset), offset, with_payload: false, with_vector: false,
    };

    // 4. Đây mới là một trang ứng viên. Backend sẽ kiểm tra lại bằng SQL rồi mới chọn Top K.
    if (filters.checkRelevance) {
      // Với kho tài liệu, lấy thêm ID đạt ngưỡng cosine trong cùng một lần gửi HTTP.
      // Điểm RRF chỉ cho biết thứ hạng, không cho biết tin khớp nghĩa hay chỉ trùng từ.
      const dense = { ...denseQuery, with_payload: false, with_vector: false };
      const result = await this.request('POST', '/points/query/batch', { searches: [hybrid, dense] }, signal);
      const parsed = z.object({ result: z.tuple([searchResult, searchResult]) }).safeParse(result);
      if (!parsed.success) throw new AppError(503, 'QDRANT_RESPONSE_INVALID', 'Kho tài liệu trả về dữ liệu không hợp lệ.');
      const [ranked, semantic] = parsed.data.result;
      const ids = new Set(semantic.points.map(point => point.id));
      return ranked.points.map(point => ({ ...point, semanticMatch: ids.has(point.id) }));
    }
    const result = await this.request('POST', '/points/query', hybrid, signal);
    const parsed = z.object({ result: searchResult }).safeParse(result);
    if (!parsed.success) throw new AppError(503, 'QDRANT_RESPONSE_INVALID', 'Kho tài liệu trả về dữ liệu không hợp lệ.');
    return parsed.data.result.points;
  }

  // cleanup.ts gọi khi vector đã hết hiệu lực hoặc lần ghi chỉ mục bị lỗi.
  async remove(ids: string[], signal: AbortSignal) {
    if (!ids.length) return;
    const result = await this.request('POST', '/points/delete?wait=true&ordering=strong', { points: ids }, signal, true);
    // An absent collection already contains none of these points.
    if (result !== null && result?.result?.status !== 'completed') throw new AppError(503, 'QDRANT_WRITE_PENDING', 'Qdrant chưa xác nhận xóa chỉ mục.');
  }

  // Mọi thao tác bên trên đều gửi HTTP qua đây.
  protected async request(method: string, path: string, body: unknown, signal: AbortSignal, allowMissing = false) {
    try {
      const response = await this.fetcher(this.base + path, {
        method, headers: { 'Content-Type': 'application/json', 'api-key': this.config.key },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal,
      });
      if (response.status === 404 && allowMissing) return null;
      if (response.status === 401 || response.status === 403) throw new AppError(503, 'QDRANT_ACCESS_DENIED', 'Qdrant từ chối quyền truy cập. Kiểm tra Cluster API key.');
      if (!response.ok) throw new Error('Qdrant request failed');
      return await response.json();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'QDRANT_UNAVAILABLE', 'Chưa kết nối được kho tài liệu AI. Vui lòng thử lại.');
    }
  }
}

export const configuredVectorStore = (): VectorStore => new QdrantStore(qdrantConfig());
