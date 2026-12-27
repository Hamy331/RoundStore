import type { ListingRecord } from '../../../../listings/listing.dto.js';
import { normalizeKnowledge } from '../../../../content/content.validator.js';
import { findSubcategory } from '../../../../catalog/category-tree.js';
import { categoryMetadata } from '../../repositories/category.repository.js';
import type { ListingSearchInput } from '../../repositories/listing.repository.js';

type MatchCriteria = {
  terms: string[];
  brand?: string;
  sameType: boolean;
  typeName: string;
};

/** Chuẩn bị một lần cho cả câu tìm, kể cả khi cần đọc nhiều trang từ Qdrant. */
export async function prepareMatch(input: ListingSearchInput): Promise<MatchCriteria> {
  const { q, brand, categoryId, subcategoryId } = input;
  const terms = coreTerms(q);
  if (!categoryId || !subcategoryId) return { terms, brand, sameType: false, typeName: '' };

  // SQL đã lọc theo danh mục con. Ví dụ MacBook thuộc mục Laptop cũng khớp từ “laptop”.
  const metadata = await categoryMetadata([categoryId]);
  const typeName = subcategoryName(metadata.get(categoryId), subcategoryId);
  return { terms, brand, sameType: true, typeName };
}

/** RRF chỉ quyết định thứ tự ban đầu. Hàm này phân loại theo tên tin, thuộc tính và danh mục con. */
export function listingMatch(row: ListingRecord, criteria: MatchCriteria): 'exact' | 'related' | undefined {
  if (!matchesListingBrand(row, criteria.brand)) return;
  const title = row.title + ' ' + criteria.typeName;
  const grade = termMatch({ title, attributes: row.attributes }, criteria.terms);
  if (grade === 2) return 'exact';
  if (grade === 1 || criteria.sameType) return 'related';
}

function subcategoryName(metadata: unknown, id: string) {
  const name = findSubcategory(metadata, id)?.name;
  if (typeof name === 'string') return name;
  return name && typeof name === 'object' ? Object.values(name).filter((value) => typeof value === 'string').join(' ') : '';
}

function matchesListingBrand(row: ListingRecord, requested?: string) {
  if (!requested) return true;
  const brand = foldWords(requested);
  const attributes = row.attributes as Record<string, unknown>;
  const stored = foldWords(String(attributes?.brand ?? ''));
  if (stored) return stored === brand;
  const title = ` ${foldWords(row.title)} `;
  return !!brand && title.includes(` ${brand} `);
}

// Bỏ các từ chung chung khi so khớp tên tin.
const GENERIC_TERMS = new Set(['cho', 'va', 'voi', 'cua', 'la', 'mot', 'cac', 'nhung', 'can', 'mua', 'tim', 'ban', 'gia', 're', 'tot',
  'dep', 'loai', 'nao', 'tai', 'de', 'duoc', 'hang', 'chinh', 'moi', 'cu', 'sinh', 'vien', 'hoc', 'nguoi', 'dung', 'san', 'pham', 'do']);

/** Ví dụ “laptop cho sinh viên” chỉ giữ lại từ “laptop”. */
export function coreTerms(query: string) {
  const words = foldWords(query).split(' ').filter((word) => word.length >= 2 && !GENERIC_TERMS.has(word));
  return [...new Set(words)];
}

// Chỉ xét tiêu đề và thuộc tính vì mô tả có thể nhắc đến sản phẩm khác.
// Khớp đủ từ được 2, ít nhất một nửa được 1, còn lại được 0.
export function termMatch(listing: Pick<ListingRecord, 'title' | 'attributes'>, terms: string[]) {
  if (!terms.length) return 2;
  const values = Object.values((listing.attributes ?? {}) as Record<string, unknown>).filter((value) => typeof value === 'string' || typeof value === 'number');
  const text = ` ${foldWords([listing.title, ...values].join(' '))}`;
  const hits = terms.filter((term) => text.includes(` ${term}`)).length;
  if (hits === terms.length) return 2;
  if (hits * 2 >= terms.length) return 1;
  return 0;
}

const foldWords = (text: string) => normalizeKnowledge(text).replace(/[^a-z0-9]+/g, ' ').trim();
