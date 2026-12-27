export type SparseVector = { indices: number[]; values: number[] };

// Mỗi điểm biểu diễn một đoạn tài liệu hoặc một tin đăng.
export type VectorPoint = {
  id: string;
  vector: number[];
  lexical: SparseVector;
  payload: {
    documentId: string;
    generation: string;
    model: string;
    version: string;
    ordinal: number;
    price?: number;
    categoryId?: string;
  };
};

export type VectorFilters = { minPrice?: number; maxPrice?: number; categoryId?: string; checkRelevance?: boolean };

// score là điểm RRF. semanticMatch cho biết đoạn tài liệu có đạt ngưỡng cosine hay không.
export type VectorHit = { id: string; score: number; semanticMatch?: boolean };

export interface VectorStore {
  readonly collection: string;
  ensureCollection(signal: AbortSignal): Promise<void>;
  upsert(points: VectorPoint[], signal: AbortSignal): Promise<void>;
  search(vector: number[], model: string, offset: number, signal: AbortSignal, query: string, filters?: VectorFilters): Promise<VectorHit[]>;
  remove(ids: string[], signal: AbortSignal): Promise<void>;
}
