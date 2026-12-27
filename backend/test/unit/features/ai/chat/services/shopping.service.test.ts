import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreTerms, termMatch } from '../../../../../../src/features/ai/rag/services/listings/listing-source.service.js';
import { highlights, toCard } from '../../../../../../src/features/ai/rag/services/listings/listing-card.service.js';
import { detailsReply, money, searchReply, prepareSearch } from '../../../../../../src/features/ai/chat/services/tools/shopping.service.js';
import { emptyState } from '../../../../../../src/features/ai/chat/services/conversation/chat-memory.js';
import type { ListingCard } from '../../../../../../src/features/ai/shared/ai.type.js';

test('chỉ tin có tên sản phẩm trong tiêu đề / thuộc tính mới khớp; mô tả và từ chung chung không tính', () => {
  assert.deepEqual(coreTerms('laptop cho sinh viên'), ['laptop']);
  assert.deepEqual(coreTerms('iPhone'), ['iphone']);
  const book = { title: 'Sách Đắc Nhân Tâm', attributes: { author: 'Dale Carnegie' } };
  assert.equal(termMatch(book, coreTerms('iPhone')), 0);
  assert.equal(termMatch(book, coreTerms('laptop cho sinh viên')), 0);
  assert.equal(termMatch({ title: 'Điện thoại Apple 13 Pro', attributes: { model: 'iPhone 13 Pro' } }, ['iphone']), 2);
  assert.equal(termMatch({ title: 'iPhone13 Pro Max 128GB', attributes: {} }, ['iphone']), 2);
  assert.equal(termMatch({ title: 'Tai nghe Sony WH-1000XM4', attributes: {} }, coreTerms('tai nghe bluetooth')), 1);
});

const metadata = {
  attributes: [{ key: 'warranty', type: 'select', label: { vi: 'Bảo hành' }, options: [{ value: 'none', label: { vi: 'Hết bảo hành' } }] }],
  subcategories: [{ id: 'dien-thoai', attributes: [
    { key: 'brand', type: 'select', label: { vi: 'Hãng' }, options: [{ value: 'Apple' }] },
    { key: 'model', type: 'text', label: { vi: 'Dòng máy' } },
    { key: 'storage', type: 'select', label: { vi: 'Dung lượng' }, options: [{ value: '128gb', label: { vi: '128 GB' } }] },
    { key: 'battery_health', type: 'number', label: { vi: 'Tình trạng pin' }, unit: '%' },
  ] }],
};

test('thẻ tin có ảnh bìa, tình trạng và thông số đã đổi nhãn, bỏ hãng / dòng máy', () => {
  const listing = {
    id: 'l1', title: 'iPhone 13 Pro', price: '8500000', areaLabel: 'Quận 1, TP.HCM', images: ['a.jpg', 'b.jpg'], condition: 'LIKE_NEW', isFree: false,
    categoryId: 'electronics', subcategoryId: 'dien-thoai', match: 'exact' as const,
    attributes: { brand: 'Apple', model: 'iPhone 13 Pro', storage: '128gb', battery_health: 89, warranty: 'none' },
  };
  assert.deepEqual(highlights(listing, metadata), ['Hết bảo hành', 'Dung lượng: 128 GB', 'Tình trạng pin: 89%']);
  assert.deepEqual(highlights({ ...listing, title: 'iPhone 13 Pro 128GB' }, metadata), ['Hết bảo hành', 'Tình trạng pin: 89%']);
  assert.deepEqual(highlights({ title: 'Bộ sách', attributes: { quantity: 2 } }, {
    attributes: [{ key: 'quantity', type: 'number', label: { vi: 'Số lượng' }, unit: { vi: 'cuốn', en: 'books' } }],
  }), ['Số lượng: 2 cuốn']);
  const card = toCard(listing, metadata);
  assert.equal(card.image, 'a.jpg');
  assert.equal(card.condition, 'LIKE_NEW');
  assert.equal(card.match, 'exact');
  assert.equal(toCard({ ...listing, images: [] }, undefined).image, null);
});

const card = (id: string, match: 'exact' | 'related' = 'exact'): ListingCard => ({ id, title: id, price: '1000000', areaLabel: '', match });

test('lời dẫn nói rõ số tin đúng sản phẩm, tin cùng loại hoặc chưa có tin; không ghi mã tin', () => {
  assert.equal(money('10000000'), '10 triệu');
  assert.equal(money('2500000'), '2,5 triệu');
  const slots = { query: 'iPhone', maxPrice: '10000000' };
  const found = searchReply(slots, [card('a'), card('b'), card('c', 'related')]);
  assert.equal(found.text, 'Mình tìm được 2 tin iPhone dưới 10 triệu đang bán, kèm 1 tin cùng loại để bạn tham khảo:');
  assert.deepEqual(found.suggestions, ['So sánh cái 1 và cái 2', 'Xem chi tiết cái 1']);
  assert.match(searchReply(slots, [card('c', 'related')]).text, /^Mình chưa tìm thấy tin iPhone dưới 10 triệu đúng như bạn tìm/);
  const none = searchReply({ query: 'laptop', preferences: 'cho sinh viên', maxPrice: '10000000' }, []);
  assert.match(none.text, /^Mình chưa tìm thấy tin laptop dưới 10 triệu/);
  assert.deepEqual(none.suggestions, ['Không giới hạn ngân sách', 'Bắt đầu lại']);
  assert.match(searchReply({ query: 'laptop', preferences: 'cho sinh viên' }, [card('a')]).text, /“cho sinh viên”/);
  const details = detailsReply([{ ...card('a'), title: 'iPhone 13', condition: 'LIKE_NEW', specs: ['Dung lượng: 128 GB'], description: 'Máy đẹp' }], 1);
  assert.equal(details, 'Thông tin chính của tin bạn chọn:\n\niPhone 13\n1.000.000 đ · Như mới\nDung lượng: 128 GB\nMáy đẹp');
  assert.doesNotMatch(details, /mã tin/);
});

test('search validates current catalog, separates preferences and resets old filters on product change', () => {
  const catalog = [{ id: 'electronics', name: 'Điện tử', subcategories: [{ id: 'laptop', name: 'Laptop' }] }];
  const first = { q: 'laptop', categoryId: 'electronics', subcategoryId: 'laptop', context: 'cho sinh viên', maxPrice: '10000000' };
  const { slots, search } = prepareSearch(emptyState(), first, catalog, []);
  assert.deepEqual(search, first);
  const state = { ...emptyState(), slots };
  assert.equal(prepareSearch(state, { q: '', refine: true, maxPrice: '8000000' }, catalog, []).search.subcategoryId, 'laptop');
  assert.deepEqual(prepareSearch(state, { q: 'máy ảnh' }, catalog, []).search, { q: 'máy ảnh' });
  assert.equal(prepareSearch(state, { ...first, subcategoryId: 'fake' }, catalog, []).search.subcategoryId, undefined);
  assert.throws(() => prepareSearch(state, { q: 'x', categoryId: 'fake' }, catalog, []), { code: 'UNKNOWN_CATEGORY' });
  assert.throws(() => prepareSearch(state, { ...first, userId: 'other' }, catalog, []));
  assert.equal(prepareSearch(state, { q: '', refine: true, clear: ['maxPrice'] }, catalog, []).search.maxPrice, undefined);
  assert.equal(state.slots.maxPrice, '10000000');
});
