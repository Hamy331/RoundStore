import { foldVietnamese as normalize } from '../../../../../common/text/vietnamese.js';
import { coreTerms } from '../../../rag/services/listings/listing-source.service.js';
import type { ConversationState } from '../conversation/chat-memory.js';
import { searchArgs } from '../../chat.validator.js';
import { AppError } from '../../../../../common/errors/app-error.js';
import type { Evidence } from '../guards/reply-guard.js';

/** Gemini trả 429 (hết hạn mức gọi); gemini.provider đổi thành AppError mã này */
export const isProviderRateLimit = (error: unknown) => error instanceof AppError && error.code === 'AI_PROVIDER_RATE_LIMIT';

/** Lời báo đứng đầu câu trả lời khi trợ lý phải tìm tin không qua Gemini */
export const KEYWORD_SEARCH_NOTICE = 'Trợ lý AI đang tạm quá tải nên mình tìm theo từ khoá, kết quả có thể chưa sát như bình thường.';

/** Số tin của lần tìm / đọc tin gần nhất trong lượt này (0 nếu chưa tìm được tin nào) */
export function foundListingCount(evidence: Evidence[]) {
  const last = [...evidence].reverse().find((item) => item.tool === 'search_listings' || item.tool === 'listing_details');
  const items = (last?.data as { items?: unknown } | undefined)?.items;
  return Array.isArray(items) ? items.length : 0;
}

/** Câu trả lời thay khi Gemini 429 lúc viết câu trả lời nhưng đã tìm được tin: thẻ tin vẫn hiển thị kèm câu này */
export const foundListingsReply = (count: number) =>
  `Trợ lý AI đang tạm quá tải nên chưa viết được câu trả lời. Đây là ${count} tin mình đã tìm được cho bạn:`;

const AMOUNT = /^(\d+(?:[.,]\d+)?)(trieu|tr|nghin|ngan|k)?$/;
const UNIT = /^(?:trieu|tr|nghin|ngan|k|dong|vnd)$/;

/**
 * Gemini 429 khi phân tích câu hỏi: tự tách tên sản phẩm và ngân sách ("dưới / tối đa / khoảng X", "trên / từ X")
 * để vẫn tìm được tin. Chỉ áp dụng cho câu hỏi mua sắm; câu khác trả undefined để báo lỗi như cũ.
 * VD "Tìm iPhone 13 dưới 10 triệu" → tìm "iPhone 13", giá tối đa 10.000.000.
 */
export function fallbackSearch(previous: ConversationState, message: string) {
  // Chỉ chạy khi Gemini bị giới hạn ngay vòng đầu. Không tự tra tài khoản hoặc tài liệu.
  const q = normalize(message);
  if (/han muc|goi hien tai|thong ke|chinh sach|quy dinh|hoan tien|doi tra|bao hanh|huong dan|quota/.test(q)) return;
  if (!/\b(tim|mua|san pham|dien thoai|laptop|iphone|samsung)\b/.test(q) && previous.intent !== 'shopping') return;
  const words = message.split(/\s+/).map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
  const folded = words.map((word) => normalize(word));
  const prices: { minPrice?: string; maxPrice?: string } = {}, keep: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const two = folded[i] === 'toi' && folded[i + 1] === 'da';
    const bound = two || /^(?:duoi|khoang|tam)$/.test(folded[i]) ? 'maxPrice' : /^(?:tren|tu)$/.test(folded[i]) ? 'minPrice' : undefined;
    const at = i + (two ? 2 : 1), amount = folded[at]?.match(AMOUNT);
    if (bound && amount) {
      const unit = amount[2] ?? (UNIT.test(folded[at + 1] ?? '') ? folded[at + 1] : '');
      const value = Math.round(Number(amount[1].replace(',', '.')) * (/^(?:trieu|tr)$/.test(unit) ? 1e6 : /^(?:nghin|ngan|k)$/.test(unit) ? 1e3 : 1));
      if (value > 0 && value < 1e12) prices[bound] = String(value);
      i = at + (amount[2] || !unit ? 0 : 1);
      continue;
    }
    if (coreTerms(words[i]).length) keep.push(words[i]);
  }
  const query = keep.join(' ').slice(0, 100).trim();
  if (!query) return;
  return searchArgs.safeParse({ q: query, ...prices }).data;
}
