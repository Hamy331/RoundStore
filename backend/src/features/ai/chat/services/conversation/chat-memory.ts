import type { Content } from '../../../shared/ai.type.js';
import { MAX_TOP_K, RAG_CONFIG } from '../../../rag/rag.config.js';
import { z } from 'zod';

// Giữ tương thích với các hội thoại v1 đã lưu.
const value = z.string().trim().min(1).max(100).nullable();
const price = z.string().regex(/^\d{1,12}$/).nullable();
const slotsSchema = z.object({
  query: value.optional(), categoryId: value.optional(), subcategoryId: value.optional(), brand: value.optional(),
  minPrice: price.optional(), maxPrice: price.optional(), preferences: z.string().max(200).nullable().optional(),
  area: value.optional(), condition: value.optional(),
  attributes: z.record(z.string().min(1).max(60), value).refine(v => Object.keys(v).length <= 12).optional(),
}).strict();

/** Điều đã hỏi, hoặc người dùng đã nói sao cũng được, khi tìm món hiện tại. Không hỏi lại những điều này. */
const askedTopic = z.enum(['need', 'brand', 'budget']);
export type AskedTopic = z.infer<typeof askedTopic>;

const stateSchema = z.object({
  version: z.literal(1), intent: z.enum(['shopping', 'knowledge', 'quota', 'insights']).nullable(),
  slots: slotsSchema, pending: z.enum(['query', 'budget']).nullable(),
  results: z.array(z.string().min(1).max(100)).max(MAX_TOP_K),
  selected: z.array(z.string().min(1).max(100)).max(3),
  unclearCount: z.number().int().min(0).max(3),
  asked: z.array(askedTopic).max(3).optional(),
}).strict();
export type ConversationState = z.infer<typeof stateSchema>;
export function emptyState(): ConversationState {
  return { version: 1, intent: null, slots: {}, pending: null, results: [], selected: [], unclearCount: 0 };
}
export function readState(input: unknown): ConversationState {
  const parsed = stateSchema.safeParse(input);
  return parsed.success ? parsed.data : emptyState();
}
// intent chỉ ghi nhận tool đã chạy thành công, không dùng để giới hạn lựa chọn của Gemini.
export function rememberTool(state: ConversationState, name: string, data: Record<string, unknown>, slots?: ConversationState['slots'], asked?: AskedTopic[]) {
  state.unclearCount = 0;
  state.pending = null;
  switch (name) {
    case 'search_listings':
      state.intent = 'shopping';
      state.slots = slots ?? {};
      state.asked = asked ?? [];
      state.results = (data.items as { id: string }[]).slice(0, RAG_CONFIG.ranking.topK).map(item => item.id);
      state.selected = [];
      break;
    case 'listing_details':
      state.intent = 'shopping';
      state.selected = (data.items as { id: string }[]).map(item => item.id).slice(0, 3);
      break;
    case 'my_quota': state.intent = 'quota'; break;
    case 'my_seller_insights':
      state.intent = 'insights';
      if (Array.isArray(data.top) && data.top.length) {
        state.results = data.top.slice(0, 5).map(item => item.id);
        state.selected = [];
      }
      break;
    case 'search_knowledge': state.intent = 'knowledge'; break;
  }
}

/** DB trả tối đa 10 lượt mới nhất trước. Gemini cần thứ tự từ cũ đến mới. */
export function prepareHistory(rows: { contents: unknown }[]): Content[] {
  const turns = [...rows].reverse().map(row => row.contents as Content[]);
  return boundedHistory(turns);
}

// Giữ trọn từng lượt để lời gọi công cụ luôn đi kèm kết quả, tối đa 24.000 ký tự JSON.
export function boundedHistory(turns: Content[][]): Content[] {
  const selected: Content[][] = [];
  let size = 0;
  for (const turn of [...turns].reverse()) {
    const length = JSON.stringify(turn).length;
    if (size + length > 24_000) break;
    selected.unshift(turn);
    size += length;
  }
  return selected.flat();
}
