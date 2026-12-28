import { redact } from '../../../../../common/security/redaction.js';
import { detailsReply, emptySearchQuestion } from '../tools/shopping.service.js';
import type { AskedTopic, ConversationState } from '../conversation/chat-memory.js';
import { containsInstruction } from '../../../shared/ai-guard.js';
import { foldSpaces as normalize } from '../../../../../common/text/vietnamese.js';
import { citedIds, READ_POLICY, withoutCitations } from '../response/citations.js';

export const NO_EVIDENCE = 'Mình chưa có đủ dữ liệu đã kiểm chứng để trả lời. Bạn thử nói rõ sản phẩm hoặc nội dung RoundStore cần tìm nhé.';

export type Evidence = { tool: string; data: unknown };
const record = (v: unknown): Record<string, any> => v && typeof v === 'object' ? v as Record<string, any> : {};
const listingTools = new Set(['search_listings', 'listing_details']);
const moneyPattern = () => /(\d[\d.,\s]*?)\s*(triệu|trieu|tr\b|nghìn|nghin|ngàn|ngan|k\b|tỷ|ty\b|đồng|dong|đ(?=\s|[.,!?;)]|$)|₫|VND)/gi;
function moneyAmount(raw: string, unit: string): string {
  unit = unit.toLowerCase();
  const multiplier = /^(triệu|trieu|tr)$/.test(unit) ? 1e6 : /^(nghìn|nghin|ngàn|ngan|k)$/.test(unit) ? 1e3 : /^(tỷ|ty)$/.test(unit) ? 1e9 : 1;
  raw = raw.replace(/\s/g, '');
  // Làm tròn vì 21.49 * 1e6 ra 21489999.999999996.
  return String(multiplier === 1 ? Number(raw.replace(/[.,]/g, '')) : Math.round(Number(raw.replace(',', '.')) * multiplier));
}

function hasData(e: Evidence): boolean {
  const data = record(e.data);
  if (listingTools.has(e.tool)) return Array.isArray(data.items) && data.items.length > 0;
  if (e.tool === 'search_knowledge') return Array.isArray(data.sources) && data.sources.length > 0;
  return (e.tool === 'my_quota' && Object.keys(data).length > 0) || (e.tool === 'my_seller_insights' && data.professional === true);
}

// Mỗi nhóm dữ liệu cần ít nhất một kết quả thực sự có nội dung từ đúng công cụ.
export function missingEvidence(required: string[], evidence: Evidence[]): boolean {
  return required.some(tool => !evidence.some(e => (tool === 'listings' ? listingTools.has(e.tool) : e.tool === tool) && hasData(e)));
}

// Chỉ xét kết quả sau khi lọc. Lỗi tham số không tạo evidence nên Gemini vẫn có thể sửa.
export function emptyTools(evidence: Evidence[]) {
  const missing = new Set(evidence.map(e => e.tool));
  for (const e of evidence) if (hasData(e)) missing.delete(e.tool);
  return missing;
}

// Nhận diện dữ kiện cần có bằng chứng. Gemini vẫn tự chọn công cụ.
function claimSources(text: string): string[] {
  const q = normalize(text);
  const tools: string[] = [];
  if (/shop (?:cua )?(?:toi|minh)|thong ke|luot (?:mo|xem)|hieu qua (?:feeds|bai)|tu khoa.*(?:tang|quan tam)|shop insights|my shop|analytics/.test(q)) tools.push('my_seller_insights');
  if (/han muc|goi (?:hien tai|cua (?:toi|minh|ban))|con (?:may|bao nhieu).{0,25}(?:tin|nhap|luot)|quota/.test(q)) tools.push('my_quota');
  if (/chinh sach|quy dinh|hoan tien|doi tra|tra hang|bao hanh|dieu khoan|gia goi|\bphi\b|(?:huong dan|cach) (?:dang tin|bao cao|doi tra|mua hang|luu nhap)|policy|refund/.test(q)) tools.push('search_knowledge');
  if (/\b(?:tim|mua|gia|san pham|so sanh|dien thoai|laptop|iphone|samsung|re hon|cai thu|listing)\b/.test(q) && !tools.length) tools.push('listings');
  return tools;
}

/** Chỉ thử tra lại khi câu hỏi hoặc câu trả lời suông có dấu hiệu cần dữ liệu thật. */
export function needsLookup(message: string, candidate: string) {
  return claimSources(message).length > 0 || claimSources(candidate).length > 0
    || /\d/.test(candidate) || citedIds(candidate).length > 0;
}

/** Chỉ cho phép trả bằng mẫu nếu câu hỏi không cần phân tích hoặc nguồn khác. */
export function simpleRequest(message: string, tool: string) {
  const q = normalize(message);
  const required = tool === 'my_quota' ? 'my_quota' : 'listings';
  return !claimSources(message).some(source => source !== required)
    && !(tool === 'search_listings' && /\bchi tiet\b/.test(q))
    && !(tool === 'listing_details' && /\b(tim|re hon|khac|cheaper)\b/.test(q))
    && !/\b(va|dong thoi|sau do|roi|so sanh|tu van|nen mua|nen chon|giai thich|vi sao|tai sao|huong dan|compare|recommend|explain)\b/.test(q);
}

/** Nếu không xác minh được câu trả lời, dựng lại từ các trường do backend cung cấp. */
export function evidenceFallback(evidence: Evidence[]): string {
  if (evidence.length === 1 && evidence[0].tool === 'listing_details') {
    const { items } = record(evidence[0].data);
    if (items?.length) return redact(detailsReply(items, items.length)).slice(0, 7000);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const e of evidence) {
    const data = record(e.data);
    if (listingTools.has(e.tool)) for (const item of data.items ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      lines.push(`${item.title} — ${Number(item.price).toLocaleString('vi-VN')} đ${item.areaLabel ? ` — ${item.areaLabel}` : ''}.`);
    }
    if (e.tool === 'my_quota') {
      if (data.plan?.name) lines.push(`Gói hiện tại: ${data.plan.name}.`);
      for (const [label, values] of [['Đã sử dụng', data.usage], ['Còn lại', data.remaining]] as const) {
        for (const [key, value] of Object.entries(record(values))) {
          const name = ({ drafts: 'tin nháp', today: 'tin đăng hôm nay', active: 'tin đang hiển thị', listings: 'tin đăng', boosts: 'lượt đẩy tin', listingsToday: 'tin có thể đăng hôm nay', activeListings: 'tin đang hiển thị', promotionsThisMonth: 'lượt đẩy tin trong tháng' } as Record<string, string>)[key] ?? key;
          if (typeof value === 'number' || value === null) lines.push(`${label} (${name}): ${value === null ? 'không giới hạn' : value}.`);
        }
      }
      for (const group of data.groups ?? []) lines.push(`${group.name}: đã dùng ${group.used}/${group.limit} lượt; cấp lại ${group.cycleEndsAt}.`);
      if (data.professional) lines.push(`Người bán Professional: ${data.professional.active ? 'còn hiệu lực' : 'không có hiệu lực'}.`);
    }
    if (e.tool === 'my_seller_insights' && data.professional === true) {
      lines.push(`Kỳ ${data.periodStart} – ${data.periodEnd}; kỳ trước ${data.previousStart} – ${data.previousEnd} (giờ Việt Nam).`);
      if (data.coverage?.views?.comparisonAvailable) {
        const difference = data.totals.views - data.totals.viewsPrev;
        lines.push(`Tổng lượt mở: ${data.totals.views}; kỳ trước: ${data.totals.viewsPrev}; ${difference >= 0 ? 'tăng' : 'giảm'} ${Math.abs(difference)} lượt.`);
      } else lines.push(`Lượt mở đã đo: ${data.totals.views}. Chưa đo đủ hai kỳ để so sánh.`);
      if (data.top?.[0]) lines.push(`Tin được mở nhiều nhất: ${data.top[0].title} — ${data.top[0].views} lượt (${data.top[0].location}).`);
      for (const keyword of data.keywords ?? []) lines.push(`${keyword.keyword}: ${keyword.users} người tìm${keyword.growing ? ' · đang tăng' : ''}.`);
      for (const post of data.feeds ?? []) lines.push(`Bài ${post.location}: ${post.reach} tài khoản tiếp cận trong kỳ, ${post.likes} lượt thích và ${post.comments} bình luận hiện có.`);
      for (const source of ['keywords', 'feeds']) if (!data.coverage?.[source]?.currentComplete || !data.coverage?.[source]?.comparisonAvailable) lines.push(`${source === 'keywords' ? 'Từ khoá' : 'Feeds'}: chưa đo đủ hai kỳ.`);
    }
  }
  const parts = lines.length ? [`Dữ liệu mình vừa kiểm tra được:\n${lines.join('\n')}`.slice(0, 7000)] : [];
  if (evidence.some(e => e.tool === 'search_knowledge' && hasData(e))) parts.push(READ_POLICY);
  return redact(parts.join('\n\n') || NO_EVIDENCE);
}

type PricedListing = { id: string; title: string; price: string };
const CHEAPER = /(?:re|thap|it) hon(?: \S+){0,3} ?$/;
const PRICIER = /(?:dat|cao|nhieu) hon(?: \S+){0,3} ?$/;
const APART = /(?:chenh(?: lech)?|cach|tiet kiem)(?: \S+){0,3} ?$/;

/** “rẻ hơn 4.490.000 đ”: đúng bằng hiệu giá hai tin, hoặc lệch không quá 2% khi có chữ khoảng / gần. */
function isPriceGap(amount: number, before: string, subject: PricedListing | undefined, listings: PricedListing[]) {
  const cheaper = CHEAPER.test(before), pricier = PRICIER.test(before);
  if (!cheaper && !pricier && !APART.test(before)) return false;
  const slack = /(?:khoang|gan|tam) ?$/.test(before) ? 0.02 : 0;
  return (subject ? [subject] : listings).some(a => listings.some(b => {
    const gap = Number(b.price) - Number(a.price); // dương: a rẻ hơn b
    if (!gap || (subject && ((cheaper && gap < 0) || (pricier && gap > 0)))) return false;
    return Math.abs(Math.abs(gap) - amount) <= Math.abs(gap) * slack;
  }));
}

/** Bỏ dấu từng ký tự để vị trí trong chuỗi mới trùng với chuỗi gốc. */
const foldInPlace = (text: string) => [...text].map(char => normalize(char) || ' ').join('');

/** Vị trí tên tin trong câu đã bỏ dấu. Tên ngắn nằm trong tên dài hơn thì chỉ lấy tên dài. */
function findNames<T extends { title: string }>(label: string, listings: T[]) {
  return listings.flatMap(item => {
    const title = normalize(item.title ?? '');
    return title ? [...label.matchAll(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))].map(m => ({ item, at: m.index, end: m.index + title.length })) : [];
  }).filter((name, _, all) => !all.some(other => other.at <= name.at && other.end >= name.end && other.end - other.at > name.end - name.at))
    .sort((a, b) => a.at - b.at);
}

/** Giá đứng ngay sau tên tin nào thì phải là giá của tin đó. Giá nêu tiếp theo có thể là của tin đang so sánh. */
function pricesMatch(line: string, listings: PricedListing[], prices: Set<string>) {
  const text = line.normalize('NFC').replace(/\s+/g, ' ');
  const amounts = [...text.matchAll(moneyPattern())];
  if (!amounts.length) return true;
  const label = foldInPlace(text);
  const names = findNames(label, listings);
  const named = new Set(names.map(name => name.item.id));
  let last = 0;
  return amounts.every(m => {
    const amount = moneyAmount(m[1], m[2]);
    const owner = names.filter(name => name.end <= m.index).at(-1);
    const first = !!owner && owner.end >= last;
    last = m.index;
    if (isPriceGap(Number(amount), label.slice(0, m.index), owner?.item, listings)) return true;
    if (!prices.has(amount)) return false;
    if (first) return amount === String(Number(owner.item.price));
    return !!owner || named.size !== 1 || amount === String(Number(names[0].item.price));
  });
}

type SpecListing = { title: string; specs?: string[] };
const LESS = /(?:\bit|thap|nho|ngan|\bcu) hon(?: (?:khoang|gan|tam|den|toi))?\s*$/;
const MORE = /(?:nhieu|cao|\blon|\bdai|\bmoi|rong) hon(?: (?:khoang|gan|tam|den|toi))?\s*$/;
const SPEC_APART = /(?:chenh(?: lech)?|cach)(?: nhau)?(?: (?:khoang|gan|tam|den|toi))?\s*$/;

/** Thông số dạng số: “Số km đã đi: 4000 km” → { key: 'so km da di', value: 4000, unit: 'km' }. Năm sản xuất có đơn vị là năm. */
function numericSpecs(item: SpecListing) {
  return (item.specs ?? []).flatMap(spec => {
    const m = normalize(spec).match(/^([^:]+): ([\d.,]+) ?(%|[a-z]*)$/);
    if (!m) return [];
    return [{ key: m[1], value: Number(m[2].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')), unit: m[3] || (/\bnam\b/.test(m[1]) ? 'nam' : '') }];
  });
}

/** “đi ít hơn 14.000 km”, “mới hơn 1 năm”: đúng bằng hiệu của cùng một thông số giữa hai tin, và không ngược chiều. */
function isSpecGap(line: string, at: number, raw: string, listings: SpecListing[]) {
  const label = foldInPlace(line);
  const before = label.slice(0, at);
  const less = LESS.test(before), more = MORE.test(before);
  if (!less && !more && !SPEC_APART.test(before)) return false;
  const unit = label.slice(at + raw.length).match(/^ ?(%|[a-z]+)/)?.[1];
  if (!unit) return false;
  const amount = Number(raw.replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.'));
  const slack = /(?:khoang|gan|tam)\s*$/.test(before) ? 0.02 : 0;
  const subject = findNames(label, listings).filter(name => name.end <= at).at(-1)?.item;
  return (subject ? [subject] : listings).some(a => numericSpecs(a).some(x => x.unit === unit && listings.some(b =>
    numericSpecs(b).some(y => {
      const gap = x.value - y.value; // dương: a lớn hơn b
      if (y.key !== x.key || y.unit !== unit || !gap || (subject && ((less && gap > 0) || (more && gap < 0)))) return false;
      return Math.abs(Math.abs(gap) - amount) <= Math.abs(gap) * slack;
    }))));
}

/** Đối chiếu tiền, số liệu, ID, đường dẫn và nguồn với kết quả của lượt hiện tại. */
export function referencesMatch(text: string, evidence: Evidence[]): boolean {
  const data = JSON.stringify(evidence);
  const listings: PricedListing[] = evidence.flatMap(e =>
    listingTools.has(e.tool) ? record(e.data).items ?? [] : e.tool === 'my_seller_insights' ? record(e.data).top ?? [] : []);
  const prices = new Set(listings.map(item => String(Number(item.price))));
  const numbers = new Set<string>();
  function collect(value: unknown) {
    if (typeof value === 'number') numbers.add(String(value));
    else if (typeof value === 'string') {
      if (/^\d+(\.\d+)?$/.test(value)) numbers.add(String(Number(value)));
      for (const m of value.replace(/(\d)(?=km\b)/gi, '$1 ').matchAll(/(?<![\p{L}\p{N}_])\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu)) numbers.add(m[0].replace(/[.,]/g, ''));
      for (const m of value.matchAll(moneyPattern())) prices.add(moneyAmount(m[1], m[2]));
    } else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  }
  evidence.forEach(e => collect(e.data));
  const uuids = text.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi) ?? [];
  if (uuids.some(id => !data.includes(id))) return false;
  for (const m of text.matchAll(/(?:mã tin|ma tin|listing id)\s*[:#]\s*([\w-]+)/gi)) {
    if (!listings.some(item => item.id === m[1])) return false;
  }
  const sources = evidence.flatMap(e => e.tool === 'search_knowledge' ? record(e.data).sources ?? [] : []);
  if (citedIds(text).some(id => !sources.some((s: any) => s.id === id))) return false;
  const urls = text.match(/https?:\/\/[^\s)\]]+/g) ?? [];
  if (urls.some(url => !data.includes(url))) return false;
  // Nếu một dòng nêu rõ một tin, không lấy giá của tin khác để xác nhận dòng đó.
  if (!text.split('\n').every(line => pricesMatch(line, listings, prices))) return false;
  // “4.” ở đầu dòng là số thứ tự của danh sách, không phải số liệu.
  const withoutReferences = withoutCitations(text).replace(/^[ \t]*(?:\*\*)?\d{1,2}[.)](?:\*\*)?(?=\s)/gm, '').replace(moneyPattern(), '').replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '');
  const compared = evidence.filter(e => e.tool === 'listing_details').flatMap(e => (record(e.data).items ?? []) as SpecListing[]);
  // Viết liền “5.000km” cũng phải kiểm tra như “5.000 km”.
  for (const line of withoutReferences.normalize('NFC').replace(/(\d)(?=km\b)/gi, '$1 ').split('\n')) {
    for (const m of line.matchAll(/(?<![\p{L}\p{N}_])\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu)) {
      if (!numbers.has(m[0].replace(/[.,]/g, '')) && !isSpecGap(line, m.index, m[0], compared)) return false;
    }
  }
  return true;
}

// chat-system.md trả dấu hiệu nội bộ. Không hiển thị phần chữ mô hình tự viết sau dấu hiệu.
export function readRedirect(text: string) {
  if (text.startsWith('[CHÀO]')) return 'greeting';
  if (text.startsWith('[TỪ CHỐI]')) return 'offscope';
  if (text.startsWith('[HỎI LẠI]')) return 'unclear';
  return undefined;
}

/**
 * Bỏ các dòng không khớp dữ liệu, giữ phần còn lại của câu trả lời chính sách.
 * Không giữ gì nếu dòng mở đầu (thường là kết luận) sai, quá nửa số dòng sai, hoặc phần còn lại không dẫn nguồn.
 */
function keepLines(text: string, check: (line: string) => string | undefined): string | undefined {
  const lines = text.split('\n').filter(line => line.trim());
  const checked = lines.map(check);
  const kept = checked.filter(line => line !== undefined);
  const introOnly = /:\**\s*$/.test(lines[0] ?? '');
  if (!checked[0] && !introOnly) return undefined;
  if (kept.length * 2 < lines.length || !citedIds(kept.join('\n')).length) return undefined;
  return kept.join('\n');
}

function quotaFields(q: string) {
  const drafts = /\bnhap\b/.test(q) && /\b(?:con|luu them)\b/.test(q);
  const plan = /\b(?:goi (?:hien tai|cua ban)|ban (?:hien )?dang (?:su dung|dung) goi|tai khoan cua ban: .*goi)\b/.test(q);
  return { drafts, plan };
}

/** Không tách số tiền, nhóm [nguồn:a; b] hay trích dẫn đặt sau dấu chấm. */
function splitClaims(line: string) {
  const sentences = line.split(/(?<=[.!?;\]])[ \t]+(?![ \t]|\[(?:nguồn|source):|[^\s\[\]]+\])/i);
  return sentences.flatMap(sentence => {
    const { drafts, plan } = quotaFields(normalize(sentence));
    return (drafts || plan) && citedIds(sentence).length ? sentence.split(/\s+(?=và\s)/i) : [sentence];
  });
}

function checkPolicyLine(line: string, otherTools: Evidence[], sources: { id: string }[]) {
  const checked: string[] = [];
  for (const part of splitClaims(line)) {
    if (/^\s*\d{1,2}\.$/.test(part)) { checked.push(part); continue; } // Số thứ tự.
    const ids = citedIds(part);
    const cited = sources.filter(source => ids.includes(source.id));
    if (ids.some(id => !cited.some(source => source.id === id))) return;

    // Nguồn chính sách không chứng minh số nháp còn lại, kể cả khi hai số trùng nhau.
    const plain = withoutCitations(part).replace(/\s+([.!?;])/g, '$1').trimEnd();
    const q = normalize(plain);
    const { drafts, plan } = quotaFields(q);
    if (drafts || plan) {
      const quota = record(otherTools.find(e => e.tool === 'my_quota')?.data);
      const remaining = quota.remaining?.drafts, name = quota.plan?.name;
      if (drafts && typeof remaining !== 'number') return;
      if (plan && (!name || !q.includes(normalize(name)))) return;
      const data = { drafts: drafts ? remaining : undefined, plan: plan ? name : undefined };
      if (!referencesMatch(plain, [{ tool: 'my_quota', data }])) return;
      checked.push(plain);
      continue;
    }

    // Mỗi ý chính sách chỉ được dùng các đoạn nó dẫn. Ý khác lấy số liệu từ tool của lượt này.
    if (!ids.length && missingEvidence(claimSources(part).filter(tool => tool.startsWith('my_')), otherTools)) return;
    const allowed = ids.length ? [{ tool: 'search_knowledge', data: { sources: cited } }] : otherTools;
    if (!referencesMatch(part, allowed)) return;
    checked.push(part);
  }
  return checked.join(' ');
}

/** Dữ liệu cá nhân luôn thuộc người đăng nhập, kể cả khi câu hỏi nhắc tên người khác. */
export function ownAccount(text: string, evidence: Evidence[]) {
  const personal = evidence.some(e => (e.tool === 'my_quota' || e.tool === 'my_seller_insights') && hasData(e));
  if (!personal || text === NO_EVIDENCE || /tài khoản của bạn/i.test(text)) return text;
  return `Theo tài khoản của bạn:\n${text}`;
}

/** Thiếu một nguồn thì dựng phần còn lại từ dữ liệu thật, không dùng lời đoán của Gemini. */
function partialAnswer(safe: string, evidence: Evidence[], missing: Set<string>, question: string) {
  const available = evidence.filter(hasData);
  if (!available.length) return NO_EVIDENCE;
  const answers: string[] = [];
  const facts = available.filter(e => e.tool !== 'search_knowledge');
  const quota = record(facts.find(e => e.tool === 'my_quota')?.data);
  const q = normalize(question);
  if (facts.length === 1 && /\bnhap\b/.test(q) && typeof quota.remaining?.drafts === 'number') {
    answers.push('Bạn có thể lưu thêm ' + quota.remaining.drafts + ' tin nháp.');
    if (/\bgoi\b/.test(q) && quota.plan?.name) answers.push('Gói hiện tại của bạn là ' + quota.plan.name + '.');
  } else if (facts.length) answers.push(evidenceFallback(facts));

  // Nếu chỉ thiếu dữ liệu cá nhân, vẫn giữ kết luận chính sách có trích dẫn hợp lệ.
  const sources = available.flatMap(e => e.tool === 'search_knowledge' ? record(e.data).sources : []);
  if (sources.length) {
    const cited = containsInstruction(safe) ? [] : safe.split('\n').flatMap(splitClaims)
      .filter(part => citedIds(part).length && checkPolicyLine(part, [], sources));
    answers.push(cited.join('\n') || READ_POLICY);
  }
  if (missing.has('search_knowledge')) answers.push('Mình chưa tìm thấy tài liệu phù hợp để xác nhận phần chính sách.');
  if (missing.has('my_quota')) answers.push('Mình chưa xác nhận được hạn mức tài khoản.');
  if (missing.has('my_seller_insights')) answers.push('Mình chưa có đủ dữ liệu thống kê của shop.');
  if ([...missing].some(tool => listingTools.has(tool))) answers.push('Mình chưa tìm được tin đăng phù hợp trong lần tra này.');
  return redact(answers.join('\n'));
}

/** Bảo hành, đổi trả là lời của người bán khi chính tin có ghi. Nói về quy định của RoundStore thì vẫn cần tài liệu. */
function withoutListingTerms(text: string, evidence: Evidence[]) {
  const listings = evidence.filter(e => listingTools.has(e.tool));
  if (!listings.length || /roundstore|restore/i.test(text)) return text;
  const data = JSON.stringify(listings).normalize('NFC').toLowerCase();
  // “Tiết kiệm chi phí” là nói tiền mua món đồ, không phải phí dịch vụ.
  let plain = text.normalize('NFC').replace(/(?:tiết kiệm|tối ưu|giảm) chi phí/gi, '');
  if (listings.some(e => (record(e.data).items ?? []).some((item: { isFree?: boolean }) => item.isFree))) plain = plain.replace(/miễn phí/gi, '');
  for (const term of ['bảo hành', 'đổi trả', 'trả hàng', 'hoàn tiền']) {
    if (data.includes(term)) plain = plain.replace(new RegExp(term, 'gi'), '');
  }
  return plain;
}

/** Kiểm tra bằng code ngay trên dữ liệu đã lấy, không gửi thêm yêu cầu tới Gemini. */
export function guardedAnswer(candidate: string, evidence: Evidence[], question = '',
  slots: ConversationState['slots'] = {}, asked: AskedTopic[] = []): string {
  if (!evidence.length) return NO_EVIDENCE;
  // Chỉ hỏi tiếp khi tìm tin thành công nhưng không có kết quả. Giữ nguyên kiểm tra cho các nguồn khác.
  if (evidence.every(e => {
    const items = record(e.data).items;
    return e.tool === 'search_listings' && Array.isArray(items) && items.length === 0;
  })) {
    return `Mình chưa tìm thấy tin phù hợp trong lần tìm này. ${emptySearchQuestion(slots, candidate, asked)}`;
  }
  const safe = redact(candidate);
  const missing = emptyTools(evidence);
  if (missing.size) return partialAnswer(safe, evidence, missing, question);
  if (containsInstruction(safe)) return evidenceFallback(evidence);
  if (!evidence.some(e => e.tool === 'search_knowledge')) {
    return !missingEvidence(claimSources(withoutListingTerms(safe, evidence)), evidence) && referencesMatch(safe, evidence)
      ? safe : evidenceFallback(evidence);
  }

  // Chỉ giữ dòng khi từng ý trong đó đều khớp đúng nguồn.
  const sources = evidence.flatMap(e => e.tool === 'search_knowledge' ? record(e.data).sources ?? [] : []);
  const otherTools = evidence.filter(e => e.tool !== 'search_knowledge');
  const kept = keepLines(safe, line => checkPolicyLine(line, otherTools, sources));
  return kept ?? evidenceFallback(evidence);
}
