// Bộ nhớ phải đọc được kết quả của lượt trước ngay cả khi quản trị viên giảm Top K.
export const MAX_TOP_K = 50;

/** Chỉ dùng mặc định khi biến thiếu hoặc để trống. Giá trị 0 được kiểm tra như mọi số khác. */
export function readRagConfig(env: NodeJS.ProcessEnv) {
  function numberSetting(key: string, fallback: number) {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new RangeError(`${key} phải là số hữu hạn.`);
    return value;
  }

  function integer(key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const value = numberSetting(key, fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(`${key} phải là số nguyên từ ${min} đến ${max}.`);
    }
    return value;
  }

  const maxChunkSize = integer('RAG_CHUNK_SIZE', 1500, 2);
  const overlap = integer('RAG_CHUNK_OVERLAP', 200, 0);
  const topK = integer('RAG_TOP_K', 5, 1, MAX_TOP_K);
  const candidates = integer('RAG_CANDIDATES', 200);
  const denseThreshold = numberSetting('RAG_DENSE_THRESHOLD', 0.55);
  if (overlap >= maxChunkSize) throw new RangeError('RAG_CHUNK_OVERLAP phải nhỏ hơn RAG_CHUNK_SIZE.');
  if (topK > candidates) throw new RangeError('RAG_TOP_K không được vượt quá RAG_CANDIDATES.');
  if (denseThreshold < 0 || denseThreshold > 1) throw new RangeError('RAG_DENSE_THRESHOLD phải nằm trong khoảng 0 đến 1.');

  return {
    // 1. Chia tài liệu theo đề mục và độ dài. Mỗi tin đăng dùng một đoạn.
    chunking: {
      maxChunkSize,
      overlap,
      maxChunks: integer('RAG_MAX_CHUNKS', 40),
    },

    // 2. Gemini và collection Qdrant phải dùng cùng số chiều.
    embedding: { dimensions: 768, distance: 'Cosine' },

    // 3. Qdrant gộp thứ hạng bằng RRF và trả từng trang ứng viên.
    search: {
      denseThreshold,
      sparseThreshold: 0.000001,
      fusion: 'rrf',
      candidates,
      pageSize: 40,
    },

    // 4. Backend kiểm tra dữ liệu rồi lấy tối đa topK kết quả cho mỗi lần gọi tool.
    ranking: {
      topK,
      knowledgeCandidates: Math.min(candidates, Math.max(20, topK)),
      keywordMatchThreshold: 0.6,
    },

    // 5. Worker nhận việc sau NOTIFY. Chỉ hẹn giờ lại khi còn việc hoặc gặp lỗi.
    indexing: {
      batchSize: integer('AI_LISTING_INDEX_BATCH_SIZE', 10, 1, 50),
      retryDelaysMs: [5_000, 30_000, 120_000],
      timeoutMs: 150_000,
      leaseMs: 180_000,
    },

    cleanup: { intervalMs: 300_000, timeoutMs: 20_000 },
  } as const;
}

export const RAG_CONFIG = readRagConfig(process.env);
