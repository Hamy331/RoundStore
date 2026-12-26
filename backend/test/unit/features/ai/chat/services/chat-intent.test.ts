import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyState, readState } from '../../../../../../src/features/ai/chat/services/conversation/chat-memory.js';
import { localDecision, SCOPES } from '../../../../../../src/features/ai/chat/services/guards/input-guard.js';
import type { AiProvider, Content } from '../../../../../../src/features/ai/shared/ai.type.js';
import { runConversation } from '../../../../../../src/features/ai/chat/services/conversation/chat-conversation.js';
import { declarations } from '../../../../../../src/features/ai/chat/services/tools/chat-tools.js';

test('Vietnamese conversation requests get a local answer and preserve the shopping context', () => {
  const state = { ...emptyState(), slots: { query: 'laptop' } };
  for (const message of ['Nói tiếng việt đc ko', 'Bạn nói được tiếng Việt không?', 'Can you speak Vietnamese?']) {
    const result = localDecision(state, message);
    assert.match(result?.reply?.text ?? '', /tiếng Việt/);
    assert.deepEqual(result?.state, state);
  }
  assert.equal(localDecision(state, 'Tìm sách học nói tiếng Việt'), undefined);
});


const answer = (text: string): Content => ({ role: 'model', parts: [{ text }] });
const fn = (name: string, args: unknown) => ({ functionCall: { name, args } });
const call = (name: string, args: unknown): Content => ({ role: 'model', parts: [fn(name, args)] });
function provider(...steps: Content[]): AiProvider {
  return {
    embeddingModel: 'fake', embed: async () => assert.fail(), verifyGrounding: async () => true,
    generate: async (_, tools) => {
      assert.equal(tools.length, 5);
      const step = steps.shift();
      assert.ok(step, 'Unexpected extra model call');
      return step;
    },
  };
}
const options = { declarations, signal: new AbortController().signal, execute: async () => assert.fail('unexpected tool execution') };

test('no regex routes shopping, policy, quota, insights, ordinals, or short refinements', () => {
  const state = { ...emptyState(), results: ['b','a'], selected: ['a'], slots: { query: 'ghế' } };
  for (const q of ['Hạn mức của tôi?', 'Chính sách hoàn tiền?', 'Shop của tôi có bao nhiêu lượt mở?', 'tìm cái ba lô',
    'cái thứ hai', 'rẻ hơn', '5 triệu', 'Chỉ Samsung', 'So sánh cái 1 và cái 2', 'tiếp tục tìm', 'Tìm máy đo thời tiết']) {
    assert.equal(localDecision(state, q), undefined, q);
  }
});

test('Gemini chooses several tools for one question, the verifier receives both results', async () => {
  const calls: string[] = [];
  const message = 'Hạn mức của tôi còn bao nhiêu và quy định đăng tin là gì?';
  const model = provider({ role: 'model', parts: [fn('my_quota', {}), fn('search_knowledge', { query: 'Đăng tin' })] },
    answer('Bạn còn 2 tin.\nĐăng tin cần hình ảnh [nguồn:p1].'));
  let verified = false;
  model.verifyGrounding = async input => {
    assert.equal(input.question, message);
    assert.equal((input.evidence as unknown[]).length, 2);
    verified = true;
    return true;
  };
  const result = await runConversation({ ...options, provider: model, message,
    execute: async name => {
      calls.push(name);
      return name === 'my_quota' ? { remaining: 2 } : { sources: [{ id: 'p1', text: 'Đăng tin cần hình ảnh' }] };
    },
  });
  assert.deepEqual(calls, ['my_quota', 'search_knowledge']);
  assert.equal(result.contents[2].parts.length, 2);
  assert.match(result.text, /2 tin/);
  assert.ok(verified);
});

test('budget question retains criteria, short refinement reuses them and a successful search stores card order', async () => {
  const first = await runConversation({ ...options, message: 'Tìm điện thoại Samsung',
    provider: provider(call('search_listings', { q: 'điện thoại', brand: 'Samsung', askBudget: true })) });
  assert.equal(first.state.pending, 'budget');
  assert.match(first.text, /ngân sách/);
  const model = provider(call('search_listings', { q: '', refine: true, maxPrice: '5000000' }), answer('Có điện thoại Samsung.'));
  const generate = model.generate;
  model.generate = (contents, ...rest) => {
    assert.match(contents[0].parts[0].text!, /Samsung/);
    return generate(contents, ...rest);
  };
  const second = await runConversation({ ...options, provider: model, message: '5 triệu', previous: first.state,
    execute: async (name, args) => {
      assert.equal(name, 'search_listings');
      assert.deepEqual(args, { q: 'điện thoại', brand: 'Samsung', maxPrice: '5000000' });
      return { items: [{ id: 'b' }, { id: 'a' }] };
    },
  });
  assert.deepEqual(second.state.results, ['b','a']);
  assert.equal(second.state.pending, null);
  assert.equal(second.state.slots.maxPrice, '5000000');
  assert.equal(first.state.slots.maxPrice, undefined);
  assert.deepEqual(second.contents[0].parts, [{ text: '5 triệu' }]);
  assert.deepEqual(readState(second.state), second.state);
  assert.deepEqual(readState({ version: 99 }), emptyState());
});

test('redirect after a tool call discards the new data and keeps the previous selection', async () => {
  const previous = { ...emptyState(), slots: { query: 'chậu cây' }, selected: ['pot-2'] };
  const result = await runConversation({ ...options, message: 'Hướng dẫn chăm hoa lan', previous,
    provider: provider(call('search_listings', { q: 'hoa' }), answer('[TỪ CHỐI]')),
    execute: async () => ({ items: [{ id: 'unrelated' }] }),
  });
  assert.deepEqual(result.state, previous);
  assert.ok(SCOPES.includes(result.text));
  assert.doesNotMatch(JSON.stringify(result), /unrelated/);
  const greeting = await runConversation({ ...options, message: 'chàooo bạn iu', previous, provider: provider(answer('[CHÀO]')) });
  assert.match(greeting.text, /^Chào bạn/);
  assert.deepEqual(greeting.state, previous);
});

test('noise escalates without losing filters or reading the catalog and history', async () => {
  let previous = emptyState();
  previous.pending = 'budget';
  previous.slots.query = 'sách';
  for (let i = 1; i <= 3; i++) {
    const result = await runConversation({ ...options, previous, message: 'asdfgh', provider: provider(),
      loadContext: async () => assert.fail('input guard must run first') });
    assert.equal(result.state.unclearCount, i);
    assert.equal(result.state.pending, 'budget');
    assert.equal(result.state.slots.query, 'sách');
    if (i === 3) assert.equal(result.suggestions?.length, 3);
    previous = result.state;
  }
  assert.deepEqual(localDecision(previous, 'Bắt đầu lại')?.state, emptyState());
});

test('only displayed IDs may be selected and an invented price reference cannot trigger a search', async () => {
  const previous = { ...emptyState(), results: ['b', 'a'] };
  const executed: unknown[] = [];
  const result = await runConversation({ ...options, previous, message: 'Cái thứ hai',
    provider: provider(call('listing_details', { ids: ['fake'] }), call('listing_details', { ids: ['a'] }), answer('Ghế')),
    execute: async (_, args) => { executed.push(args); return { items: [{ id: 'a', title: 'Ghế', price: '1' }] }; },
  });
  assert.deepEqual(executed, [{ ids: ['a'] }]);
  assert.deepEqual(result.state.selected, ['a']);
  assert.deepEqual(result.contents[2].parts[0].functionResponse?.response, { error: { code: 'UNKNOWN_LISTING', message: 'Chỉ chọn tin đã hiển thị.' } });
  const cheaper = await runConversation({ ...options, previous: result.state, message: 'Rẻ hơn',
    provider: provider(call('search_listings', { q: 'Ghế', cheaperThanId: 'a' }), answer('Đã tìm thấy ghế.')) });
  assert.deepEqual(cheaper.contents[2].parts[0].functionResponse?.response, { error: { code: 'INVALID_PRICE_REFERENCE', message: 'Cần đọc lại tin có giá hợp lệ.' } });
  assert.deepEqual(cheaper.state, result.state);
});

test('after six calls Gemini gets a final synthesis round with tools disabled', async () => {
  const modes: unknown[] = [];
  const model = provider({ role: 'model', parts: Array.from({ length: 6 }, () => fn('my_quota', {})) }, answer('Còn 2 tin.'));
  const generate = model.generate;
  model.generate = (...args) => { modes.push(args[3]); return generate(...args); };
  await runConversation({ ...options, message: 'Tôi còn mấy lượt?', provider: model, execute: async () => ({ remaining: 2 }) });
  assert.deepEqual(modes, ['AUTO', 'NONE']);
});
