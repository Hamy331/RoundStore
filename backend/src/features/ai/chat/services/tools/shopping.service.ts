import { AppError } from '../../../../../common/errors/app-error.js';
import { foldSpaces } from '../../../../../common/text/vietnamese.js';
import { containsInstruction } from '../../../shared/ai-guard.js';
import { parse } from '../../../../../common/validation/schemas.js';
import { searchArgs, searchToolArgs } from '../../chat.validator.js';
import type { activeCategories } from '../../../rag/repositories/category.repository.js';
import type { Evidence } from '../guards/reply-guard.js';
import type { ListingCard } from '../../../shared/ai.type.js';
import type { AskedTopic, ConversationState } from '../conversation/chat-memory.js';
import { provinceNameOf } from '../../../rag/5-retrieval/listings/listing-area.js';
import { CONDITION_NAMES, conditionFilterOf, conditionNameOf } from '../../../rag/5-retrieval/listings/listing-condition.js';

type Slots = ConversationState['slots'];
type Details = ListingCard & { description?: string; condition?: string | null; specs?: string[] };

export type Catalog = Pick<Awaited<ReturnType<typeof activeCategories>>[number], 'id' | 'name' | 'subcategories'>[];

/** Chỉ chạy sau khi Gemini đã chọn search_listings. Không tự chọn tool theo câu hỏi. */
export function prepareSearch(state: ConversationState, args: unknown, catalog: Catalog | undefined, evidence: Evidence[], message = '') {
  const { refine, clear, askBudget, cheaperThanId, resultsOnly, q, context, ...filters } = parse(searchToolArgs, args);
  const old = state.slots;
  const reuse = (refine || cheaperThanId) && !(filters.categoryId && old.categoryId && filters.categoryId !== old.categoryId);
  const slots: Slots = reuse ? { ...old } : {};
  for (const key of clear ?? []) delete slots[key === 'context' ? 'preferences' : key];
  if (q && q !== slots.query) {
    delete slots.subcategoryId;
    delete slots.attributes;
  }
  Object.assign(slots, filters);
  if (q.trim()) slots.query = q.trim();
  if (context !== undefined) slots.preferences = context;

  // Chỉ dùng mã danh mục có thật. Danh mục con sai thì tìm theo danh mục cha.
  if (catalog) {
    const category = catalog.find(item => item.id === slots.categoryId);
    if (slots.categoryId && !category) throw new AppError(400, 'UNKNOWN_CATEGORY', 'Danh mục không hợp lệ.');
    if (!category?.subcategories?.some(item => item.id === slots.subcategoryId)) delete slots.subcategoryId;
  }

  // Giá mốc phải đến từ lần đọc chi tiết trong chính lượt này.
  if (cheaperThanId) {
    const details = evidence.filter(e => e.tool === 'listing_details').flatMap(e => (e.data as { items: ListingCard[] }).items);
    const price = Number(details.reverse().find(item => item.id === cheaperThanId)?.price);
    if (!Number.isFinite(price) || price <= 0) throw new AppError(400, 'INVALID_PRICE_REFERENCE', 'Cần đọc lại tin có giá hợp lệ.');
    slots.maxPrice = String(Math.min(Math.ceil(price) - 1, Number(old.maxPrice ?? Infinity), Number(slots.maxPrice ?? Infinity)));
  }

  // Còn tìm món cũ thì nhớ điều đã hỏi, sang món khác thì hỏi lại từ đầu.
  const sameItem = reuse || (!!old.query && foldSpaces(q) === foldSpaces(old.query));
  const asked = [...new Set([...(sameItem ? state.asked ?? [] : []), ...waivedTopics(message)])];

  const { query, preferences, attributes, condition, ...rest } = slots;
  const terms = [query, ...Object.values(attributes ?? {})].filter(Boolean);
  const code = conditionFilterOf(condition);
  const hint = [preferences, condition, slots.area].filter(Boolean).join(', ').slice(0, 200);
  const search = parse(searchArgs, {
    q: terms.join(' ').slice(0, 100),
    ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value != null)),
    ...(code && { condition: code }), ...(hint && { context: hint }),
  });
  return { slots, search, asked, resultsOnly, askBudget: askBudget && !slots.minPrice && !slots.maxPrice && !asked.includes('budget') };
}

// Người dùng nói rõ là không cần lọc theo giá hoặc hãng. So trên câu đã bỏ dấu.
const ANY_BUDGET = /\b(?:khong|ko) gioi han(?! (?:hang|thuong hieu)\b)|\b(?:gia|ngan sach|bao nhieu)(?: tien)?(?: nao| bao nhieu)? cung (?:duoc|ok)\b|\b(?:khong|ko) (?:quan trong|quan tam)(?: ve)? (?:gia|ngan sach)\b|\btim luon\b/;
const ANY_BRAND = /\b(?:hang|thuong hieu)(?: nao| gi)? cung (?:duoc|ok)\b|\b(?:khong|ko) (?:quan trong|quan tam|uu tien)(?: ve)? (?:hang|thuong hieu)\b/;

function waivedTopics(message: string): AskedTopic[] {
  const q = foldSpaces(message);
  return [...(ANY_BUDGET.test(q) ? ['budget' as const] : []), ...(ANY_BRAND.test(q) ? ['brand' as const] : [])];
}

// Tên hãng, dòng máy hay gặp: câu tìm đã có thì hỏi hãng là thừa. Thiếu tên nào thì chỉ hỏi thừa một lần.
const NAMED_BRAND = /\b(?:apple|iphone|ipad|macbook|imac|airpods|samsung|galaxy|xiaomi|redmi|poco|oppo|vivo|realme|honor|google|pixel|huawei|oneplus|sony|playstation|nokia|asus|dell|lenovo|thinkpad|hp|acer|msi|microsoft|surface|gigabyte|lg|tcl|panasonic|jbl|marshall|bose|garmin|amazfit|toshiba|hitachi|sharp|electrolux|aqua|canon|nikon|fujifilm|nintendo|honda|yamaha|suzuki|vinfast)\b/;

/**
 * Câu hỏi tiếp khi không có tin. Gemini chỉ chọn chủ đề, còn lời hỏi là câu cố định để tránh nêu dữ kiện chưa xác minh.
 * Mỗi chủ đề chỉ hỏi một lần cho món đang tìm: chủ đề vừa hỏi được thêm vào [asked] (trạng thái hội thoại).
 */
export function emptySearchQuestion(slots: Slots, candidate = '', asked: AskedTopic[] = []) {
  const ask = (topic: AskedTopic, question: string) => {
    asked.push(topic);
    return question;
  };
  const topic = foldSpaces(candidate);
  const query = foldSpaces(slots.query ?? '');
  const priced = !!(slots.minPrice || slots.maxPrice);
  const named = NAMED_BRAND.test(query);

  // Bộ lọc tình trạng dễ làm mất kết quả nhất nên gợi ý nới trước khi hỏi thêm.
  if (conditionNameOf(slots.condition)) return `Bạn thử bỏ lọc tình trạng${priced ? ' hoặc nới ngân sách' : ''} nhé.`;
  if (!priced && !asked.includes('budget') && /\b(ngan sach|tam gia|chi bao nhieu)\b/.test(topic)) return ask('budget', 'Bạn muốn chi khoảng bao nhiêu?');

  const canAskBrand = !slots.brand && !named && !asked.includes('brand');
  const asksBrand = /\bthuong hieu\b/.test(topic) || /\bhãng\b/i.test(candidate);
  // Đã nêu đúng mẫu máy (“iPhone 13”) thì không cần hỏi mua để làm gì.
  const canAskNeed = !slots.preferences && !(named && /\d/.test(query)) && !asked.includes('need');
  if (canAskBrand && (asksBrand || !canAskNeed)) return ask('brand', 'Bạn có ưu tiên thương hiệu nào không?');
  if (canAskNeed) return ask('need', 'Bạn định dùng sản phẩm chủ yếu để làm gì?');

  if (priced) return 'Bạn có muốn điều chỉnh ngân sách để mình tìm lại không?';
  if (slots.brand || named) return 'Bạn có muốn mình tìm thêm các hãng khác không?';
  return 'Bạn thử đổi tên sản phẩm hoặc quay lại sau nhé.';
}

/**
 * Lời dẫn cho kết quả tìm: nói rõ có bao nhiêu tin đúng sản phẩm hỏi, tin cùng loại để tham khảo, hoặc chưa có tin nào.
 * Thông tin từng tin nằm trên thẻ (ảnh, giá, tình trạng, thông số) nên lời dẫn không liệt kê lại, không ghi mã tin.
 */
export function searchReply(slots: Slots, cards: ListingCard[], message?: string, asked?: AskedTopic[]): { text: string; suggestions?: string[] } {
  const criteria = slots;
  // Tên và nhu cầu do Gemini tách có thể chứa văn bản tự sinh. Chỉ nhắc lại cụm có trong câu hỏi hoặc tên tin.
  if (message !== undefined) {
    const labels = [message, ...cards.map(card => card.title ?? '')].map(foldSpaces);
    const known = (value?: string | null) => value && /^[\p{L}\p{N} +,()-]+$/u.test(value)
      && !containsInstruction(value) && labels.some(label => label.includes(foldSpaces(value))) ? value : undefined;
    slots = { ...slots, query: known(slots.query), brand: known(slots.brand), preferences: known(slots.preferences) };
  }
  // Đếm riêng tin khớp tên và tin cùng loại để người dùng biết kết quả nào chỉ để tham khảo.
  const exact = cards.filter((card) => card.match !== 'related').length;
  const related = cards.length - exact;
  const province = provinceNameOf(slots.area);
  const condition = conditionNameOf(slots.condition);
  const what = `${subject(slots)}${condition ? ` ${condition}` : ''}${budget(slots)}${province ? ` ở ${province}` : ''}`;

  // Nếu không có tin, dựa vào tình trạng và ngân sách đang lọc để gợi ý cách tìm lại.
  if (!cards.length) {
    const priced = !!(slots.minPrice || slots.maxPrice);
    return {
      text: `Mình chưa tìm thấy tin ${slots.query ? what : 'nào'} phù hợp trong lần tìm này. ${emptySearchQuestion(criteria, '', asked)}`,
      suggestions: [...(condition ? ['Tình trạng nào cũng được'] : []), ...(priced ? ['Không giới hạn ngân sách'] : []), 'Bắt đầu lại'],
    };
  }

  // Nếu có tin, thêm lời dẫn và gợi ý thao tác theo số thẻ đang hiển thị.
  const lines = [exact
    ? `Mình tìm được ${exact} tin ${what} đang bán${related ? `, kèm ${related} tin cùng loại để bạn tham khảo` : ''}:`
    : `Mình chưa tìm thấy tin ${what} đúng như bạn tìm. Đây là ${related} tin cùng loại gần nhất:`];
  if (slots.preferences) lines.push(`Mình đã ưu tiên tin hợp với nhu cầu “${slots.preferences}”. Bạn mở tin để xem kỹ thông số nhé.`);
  return { text: lines.join('\n'), suggestions: cards.length >= 2 ? ['So sánh cái 1 và cái 2', 'Xem chi tiết cái 1'] : ['Xem chi tiết cái 1'] };
}

/** Chi tiết / so sánh các tin đã chọn: mỗi tin một khối gồm giá, tình trạng, thông số đã đổi nhãn và đoạn đầu mô tả */
export function detailsReply(items: Details[], requested: number) {
  if (!items.length) return 'Tin bạn chọn không còn hiển thị. Bạn chọn tin khác hoặc tìm lại nhé.';

  // Mỗi tin có một khối thông tin. Rút gọn mô tả dài để dễ đọc khi so sánh.
  const blocks = items.map((item, index) => {
    const head = [price(item), item.condition ? CONDITION_NAMES[item.condition] : '', item.areaLabel].filter(Boolean).join(' · ');
    const description = (item.description ?? '').replace(/\s+/g, ' ').trim();
    return [`${items.length > 1 ? `${index + 1}. ` : ''}${item.title}`, head, ...(item.specs?.length ? [item.specs.join(' · ')] : []),
      ...(description ? [description.length > 220 ? `${description.slice(0, 220)}…` : description] : [])].join('\n');
  });

  // Báo cho người dùng nếu một số tin họ chọn không còn hiển thị.
  const intro = items.length > 1 ? `So sánh nhanh ${items.length} tin bạn chọn:` : 'Thông tin chính của tin bạn chọn:';
  return [intro, ...blocks, ...(items.length < requested ? ['Một số tin đã không còn hiển thị.'] : [])].join('\n\n');
}

// Các hàm bên dưới định dạng thông tin dùng trong lời dẫn và phần chi tiết.
/** 10000000 → "10 triệu", 2500000 → "2,5 triệu", 500000 → "500 nghìn" */
export function money(value: string | number) {
  const amount = Number(value);
  const short = (n: number) => n.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
  return amount >= 1e6 ? `${short(amount / 1e6)} triệu` : amount >= 1e3 ? `${short(amount / 1e3)} nghìn` : `${amount} đồng`;
}

const price = (card: ListingCard) => (card.isFree ? 'Miễn phí' : `${Number(card.price).toLocaleString('vi-VN')} đ`);

function budget(slots: Slots) {
  if (slots.minPrice && slots.maxPrice) return ` từ ${money(slots.minPrice)} đến ${money(slots.maxPrice)}`;
  if (slots.maxPrice) return ` dưới ${money(slots.maxPrice)}`;
  return slots.minPrice ? ` từ ${money(slots.minPrice)}` : '';
}

function subject(slots: Slots) {
  const query = slots.query?.trim() || 'sản phẩm';
  // Tránh lặp tên hãng khi câu tìm đã chứa thương hiệu.
  const brand = slots.brand && !query.toLowerCase().includes(slots.brand.toLowerCase()) ? ` ${slots.brand}` : '';
  return query + brand;
}
