import type { ListingInspection } from './review.type.js';
import { reviewSchema, reviewAnswer } from './review.validator.js';
import { redactValue } from '../../../common/security/redaction.js';
import type { GeminiProvider } from '../shared/gemini.provider.js';
import { prompt, type Prompt } from '../prompts/prompt.service.js';
import { MAX_IMAGES } from '../../listings/listing.type.js';

/*
 * AI xem ảnh tin đăng chờ duyệt (job duyệt tin) và đánh giá món có phải hàng cấm không, ảnh có khớp tiêu đề và
 * danh mục không.
 * AI không tự mình từ chối tin: phải có thêm cờ từ hàng cấm của bộ lọc (autoRefusal), còn lại admin quyết định. AI soạn tin cho người bán nằm ở ai/write; quyết định duyệt nằm ở listings/services/ai-review.service.ts.
 */

/** Duyệt toàn bộ ảnh của tin trong cùng một lượt, ảnh bìa trước. */
export const AI_MAX_IMAGES = MAX_IMAGES;

/**
 * Gửi ảnh (tối đa AI_MAX_IMAGES) và nội dung đã có cho AI.
 * null khi AI trả lời hỏng; Gemini chặn vì nội dung nhạy cảm thì coi là nghi hàng cấm.
 * Lỗi nhà cung cấp (hạn mức, mạng) ném AppError. [system]: prompt khác bản đang dùng (script đánh giá so phiên bản).
 */
export async function inspectListing(provider: GeminiProvider, images: { mimeType: string; data: Buffer; position?: number }[],
  context: { category?: string | null; title?: string; description?: string }, signal: AbortSignal,
  system: Prompt = prompt('review')): Promise<ListingInspection | null> {
  if (images.length > AI_MAX_IMAGES) return null;
  const parts = [
    ...images.map(({ mimeType, data }) => ({ inlineData: { mimeType, data: data.toString('base64') } })),
    { text: JSON.stringify({ ...redactValue(context), photoNumbers: images.map((img, i) => img.position ?? i + 1) }) },
  ];
  const result = await provider.generateJson(system, parts, reviewSchema, signal);
  if (!result) return null;
  if (result.blocked) {
    return { title: '', description: '', condition: null, prohibited: true, blocked: true, mismatch: false, reason: 'AI từ chối xem vì nội dung có thể nhạy cảm.' };
  }
  const parsed = reviewAnswer.safeParse(result.value);
  if (!parsed.success) return null;
  const { title, description, condition, photoChecks, reason } = parsed.data;
  const prohibited = parsed.data.prohibited || photoChecks.includes('PROHIBITED');
  const mismatch = !prohibited && (parsed.data.mismatch || photoChecks.includes('DIFFERENT'));
  const incomplete = photoChecks.length !== images.length || photoChecks.includes('UNCLEAR');
  const fallback = prohibited ? 'Có dấu hiệu hàng cấm.'
    : mismatch ? 'Ảnh không khớp hoặc tin có nhiều món bán riêng.'
    : 'Chưa xác định được sản phẩm trong tất cả ảnh.';
  return {
    title: title.trim().slice(0, 100), description: description.trim().slice(0, 1500),
    condition: condition === 'UNKNOWN' ? null : condition, prohibited, mismatch, incomplete,
    reason: prohibited || mismatch || incomplete ? reason.trim().slice(0, 200) || fallback : '',
  };
}
