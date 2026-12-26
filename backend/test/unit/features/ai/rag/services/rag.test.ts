import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkText, readChunk } from '../../../../../../src/features/ai/rag/services/knowledge/chunking.service.js';
import { buildContext, keywordMatch, rankChunks } from '../../../../../../src/features/ai/rag/services/knowledge/retrieval.service.js';
import { lexicalVector } from '../../../../../../src/features/ai/rag/services/lexical.service.js';
import { RAG_CONFIG, readRagConfig } from '../../../../../../src/features/ai/rag/rag.config.js';

function joinOverlapping(parts: string[]) {
  const { overlap } = RAG_CONFIG.chunking;
  for (let i = 1; i < parts.length; i++) {
    assert.equal(parts[i].slice(0, overlap), parts[i - 1].slice(-overlap));
    assert.ok(parts[i].length > overlap);
  }
  return parts.map((part, i) => i ? part.slice(overlap) : part).join('');
}

test('all eight RAG settings use defaults when missing, empty or whitespace-only', () => {
  const defaults = readRagConfig({});
  assert.deepEqual(defaults.chunking, { maxChunkSize: 1500, overlap: 200, maxChunks: 40 });
  assert.equal(defaults.ranking.topK, 5);
  assert.equal(defaults.search.denseThreshold, 0.55);
  assert.equal(defaults.search.candidates, 200);
  assert.equal(defaults.indexing.batchSize, 10);
  assert.equal(defaults.indexing.intervalMs, 60_000);
  for (const blank of ['', '  \t ']) {
    assert.deepEqual(readRagConfig({
      RAG_CHUNK_SIZE: blank, RAG_CHUNK_OVERLAP: blank, RAG_MAX_CHUNKS: blank,
      RAG_TOP_K: blank, RAG_DENSE_THRESHOLD: blank, RAG_CANDIDATES: blank,
      AI_LISTING_INDEX_BATCH_SIZE: blank, AI_LISTING_INDEX_INTERVAL_MS: blank,
    }), defaults);
  }
});

test('explicit zero and trimmed numbers override RAG defaults', () => {
  const config = readRagConfig({
    RAG_CHUNK_SIZE: ' 500 ', RAG_CHUNK_OVERLAP: '0', RAG_MAX_CHUNKS: '25',
    RAG_TOP_K: '30', RAG_DENSE_THRESHOLD: '0', RAG_CANDIDATES: '75',
    AI_LISTING_INDEX_BATCH_SIZE: '50', AI_LISTING_INDEX_INTERVAL_MS: '10000',
  });
  assert.deepEqual(config.chunking, { maxChunkSize: 500, overlap: 0, maxChunks: 25 });
  assert.equal(config.ranking.topK, 30);
  assert.equal(config.ranking.knowledgeCandidates, 30);
  assert.equal(config.search.denseThreshold, 0);
  assert.equal(config.search.candidates, 75);
  assert.equal(config.indexing.batchSize, 50);
  assert.equal(config.indexing.intervalMs, 10_000);
});

test('invalid RAG settings identify the variable instead of silently falling back', () => {
  const invalid = {
    RAG_CHUNK_SIZE: ['-1', '0', '1.5'], RAG_CHUNK_OVERLAP: ['-1', '1500', '2000'],
    RAG_MAX_CHUNKS: ['0', '2.5'], RAG_TOP_K: ['0', '51', 'bad'],
    RAG_DENSE_THRESHOLD: ['-1', '1.1', 'NaN', 'Infinity'], RAG_CANDIDATES: ['0', '4', '1.2'],
    AI_LISTING_INDEX_BATCH_SIZE: ['0', '51', '1.2', 'bad'],
    AI_LISTING_INDEX_INTERVAL_MS: ['9999', '3600001', '10000.1', 'bad'],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) assert.throws(() => readRagConfig({ [key]: value }), new RegExp(key));
  }
});

test('plain text is cut between sentences and words, without losing any of them', () => {
  const text = 'Chính sách đăng tin. '.repeat(180).trim();
  const chunks = chunkText('Đăng tin', text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 1500 && chunk.endsWith('tin.')));
  assert.equal(joinOverlapping(chunks), text);
  assert.deepEqual(chunkText('Đăng tin', '  '), []);
});

test('hard cuts repeat exactly 200 characters and do not create a duplicate tail', () => {
  const text = Array.from({ length: 800 }, (_, i) => String(i).padStart(4, '0')).join('');
  const parts = chunkText('Mã', text);
  assert.deepEqual(parts, [text.slice(0, 1500), text.slice(1300, 2800), text.slice(2600)]);
  assert.equal(joinOverlapping(parts), text);
  assert.equal(chunkText('Mã', text.slice(0, 1500)).length, 1);
  assert.equal(chunkText('Mã', text.slice(0, 2800)).length, 2);
});

test('emoji on a cut or overlap boundary stay intact', () => {
  for (const at of [1299, 1499]) {
    const text = 'x'.repeat(at) + '📱' + 'y'.repeat(400);
    const [a, b] = chunkText('Mã', text);
    assert.ok(a.length <= 1500 && b.length <= 1500);
    assert.doesNotMatch(a + ' ' + b, /[\uD800-\uDFFF]/u);
    assert.equal(a + b.slice(a.length + b.length - text.length), text);
  }
});
test('a policy is cut by section and each chunk remembers its heading', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `- Mức giá số ${i} của dịch vụ đăng tin.`);
  const content = ['Chính sách RoundStore: Xu', 'Cập nhật ngày 22/12/2026.', '', 'Tóm tắt', '- 1 xu bằng 1 đồng.', 'Ví dụ:', '- Nạp 20.000 xu.', '',
    'Bảng giá', ...rows, '', '## Hoàn xu', '- Muốn đổi xu thành tiền: Không đổi được.'].join('\r\n');
  for (const title of ['Chính sách RoundStore: Xu', 'Xu']) {
    const sections = chunkText(title, content).map(readChunk);
    assert.deepEqual([...new Set(sections.map(section => section.heading))], ['Tóm tắt', 'Bảng giá', 'Hoàn xu']);
    assert.equal(sections[0].body, 'Cập nhật ngày 22/12/2026.\n- 1 xu bằng 1 đồng.\nVí dụ:\n- Nạp 20.000 xu.');
    const prices = sections.filter(section => section.heading === 'Bảng giá');
    assert.ok(prices.length > 1);
    assert.equal(joinOverlapping(prices.map(section => section.body)), rows.join('\n'));
    assert.equal(sections.at(-1)!.body, '- Muốn đổi xu thành tiền: Không đổi được.');
    assert.ok(chunkText(title, content).every(part => part.length <= 1500));
  }
});
test('short lines on their own and parent headings are kept as text', () => {
  assert.deepEqual(chunkText('Policy', 'Original'), ['Original']);
  assert.deepEqual(chunkText('Policy', 'Giờ làm việc\n\nTừ 8 giờ đến 17 giờ'), ['Giờ làm việc\nTừ 8 giờ đến 17 giờ']);
  assert.deepEqual(chunkText('Policy', '# Phí\n\n## Phí đăng tin\n\nMiễn phí.\n\n## Liên hệ'), ['# Phí đăng tin\nPhí\nMiễn phí.', 'Liên hệ']);
});
test('a document with many tiny sections stays within the chunk limit', () => {
  const content = Array.from({ length: 90 }, (_, i) => `loai-${i}: Loại hàng\n{"id":${i}}`).join('\n\n');
  const parts = chunkText('Danh mục', content);
  assert.ok(parts.length <= 40 && parts.every(part => part.length <= 1500));
  assert.equal(parts.join('\n\n'), content);
});
test('fusion ranking keeps low-scoring lexical-only candidates and removes duplicate points', () => {
  const chunks = [
    { id: 'dense', text: 'Đăng tin mới', score: 0.2 },
    { id: 'keyword-only', text: 'DRAFT_LIMIT_REACHED', score: 0.5 },
  ];
  assert.deepEqual(rankChunks([...chunks, chunks[0]]), [chunks[1], chunks[0]]);
  assert.deepEqual(rankChunks([]), []);
});

test('sparse tokens normalize Vietnamese while retaining product numbers and error terms', () => {
  assert.deepEqual(lexicalVector('GIỚI HẠN ĐĂNG TIN'), lexicalVector('gioi han dang tin'));
  assert.deepEqual(lexicalVector('  và là của ???'), { indices: [], values: [] });
  assert.notDeepEqual(lexicalVector('S23 Ultra'), lexicalVector('S24 Ultra'));
  assert.ok(lexicalVector('DRAFT_LIMIT_REACHED').indices.length === 3);
  const repeated = lexicalVector('Samsung Samsung');
  assert.equal(repeated.indices.length, 1);
  assert.ok(repeated.values[0] > 1 && repeated.values[0] < 2);
});
test('weak lexical overlap is insufficient but codes and unaccented phrases remain searchable', () => {
  const guide = 'Hướng dẫn đăng tin. Hạn mức giữ bản nháp. Cách làm hồ sơ bán hàng. Mã DRAFT_LIMIT_REACHED.';
  assert.equal(keywordMatch('Công thức làm bánh mì nguyên cám?')(guide), false);
  assert.equal(keywordMatch('Cách trồng hoa hồng ngoài ban công?')(guide), false);
  assert.equal(keywordMatch('của và là')(guide), false);
  assert.equal(keywordMatch('han muc ban nhap')(guide), true);
  assert.equal(keywordMatch('DRAFT_LIMIT_REACHED')(guide), true);
});

test('context uses only stored document metadata, without generated URLs', () => {
  const row = { id: 'chunk', documentId: 'policy', document: { title: 'Quy định' } };
  const source = { id: 'chunk', documentId: 'policy', title: 'Quy định', text: 'Nguồn thật' };
  assert.deepEqual(buildContext([{ ...row, text: 'Nguồn thật' }]), [source]);
  assert.deepEqual(buildContext([{ ...row, text: '# Phạm vi\nNguồn thật' }]), [{ ...source, section: 'Phạm vi' }]);
});
