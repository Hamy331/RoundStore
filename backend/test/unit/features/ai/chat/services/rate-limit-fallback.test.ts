import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppError } from '../../../../../../src/common/errors/app-error.js';
import type { AiProvider, Content } from '../../../../../../src/features/ai/shared/ai.type.js';
import { emptyState } from '../../../../../../src/features/ai/chat/services/conversation/chat-memory.js';
import { fallbackSearch } from '../../../../../../src/features/ai/chat/services/response/rate-limit-fallback.js';
import { runConversation } from '../../../../../../src/features/ai/chat/services/conversation/chat-conversation.js';
import { declarations } from '../../../../../../src/features/ai/chat/services/tools/chat-tools.js';

const rateLimit = () => new AppError(503, 'AI_PROVIDER_RATE_LIMIT', 'Gemini đã chạm hạn mức. Vui lòng đợi một lúc rồi thử lại.');
const signal = () => AbortSignal.timeout(5000);

test('local fallback reads product name and budget from a shopping question', () => {
  const cases: [string, Record<string, string>][] = [
    ['Tìm iPhone 13 dưới 10 triệu', { q: 'iPhone 13', maxPrice: '10000000' }],
    ['mua laptop tối đa 15tr', { q: 'laptop', maxPrice: '15000000' }],
    ['Tìm điện thoại Samsung từ 2,5 triệu', { q: 'điện thoại Samsung', minPrice: '2500000' }],
    ['tìm tủ lạnh dưới 500k', { q: 'tủ lạnh', maxPrice: '500000' }],
  ];
  for (const [message, expected] of cases) assert.deepEqual(fallbackSearch(emptyState(), message), expected, message);
});

test('local fallback skips empty requests and skips non-shopping questions', () => {
  assert.equal(fallbackSearch(emptyState(), 'Tìm sản phẩm dưới 5 triệu'), undefined);
  assert.equal(fallbackSearch(emptyState(), 'Chính sách đổi trả thế nào?'), undefined);
  const shopping = { ...emptyState(), intent: 'shopping' as const, slots: { query: 'laptop' } };
  assert.deepEqual(fallbackSearch(shopping, 'MacBook'), { q: 'MacBook' });
});

test('Gemini 429 after listings were found returns those listings instead of an error', async () => {
  const call: Content = { role: 'model', parts: [{ functionCall: { name: 'search_listings', args: { q: 'iphone' } } }] };
  let round = 0;
  const provider: AiProvider = { embeddingModel: 'test', embed: async () => [], generate: async () => { if (++round === 1) return call; throw rateLimit(); } };
  const items = [{ id: 'l1', title: 'iPhone 13', price: '9000000', areaLabel: '' }, { id: 'l2', title: 'iPhone 12', price: '7000000', areaLabel: '' }];
  const result = await runConversation({
    provider,
    history: [],
    message: 'tìm iphone',
    declarations,
    execute: async () => ({ items }),
    signal: signal(),
  });
  assert.match(result.text, /quá tải.*2 tin/);
  assert.deepEqual(result.contents.map(content => content.role), ['user', 'model']);
});

test('Gemini 429 outside shopping still reports the rate limit', async () => {
  const provider: AiProvider = { embeddingModel: 'test', embed: async () => [], generate: async () => { throw rateLimit(); } };
  await assert.rejects(runConversation({
    provider,
    history: [],
    message: 'Hạn mức của tôi?',
    declarations,
    execute: async () => assert.fail(),
    signal: signal(),
  }), { code: 'AI_PROVIDER_RATE_LIMIT' });
});

test('first-round 429 preserves keyword search, price and progress without a second model round', async () => {
  const provider: AiProvider = { embeddingModel: 'test', embed: async () => [], generate: async () => { throw rateLimit(); } };
  const result = await runConversation({
    provider, message: 'Tìm iPhone dưới 5 triệu', declarations, signal: signal(),
    execute: async (name, args, keywordOnly) => {
      assert.equal(keywordOnly, true);
      assert.equal(name, 'search_listings');
      assert.deepEqual(args, { q: 'iPhone', maxPrice: '5000000' });
      return { items: [{ id: 'a' }] };
    },
  });
  assert.deepEqual(result.state.results, ['a']);
  assert.match(result.text, /từ khoá/);
});
