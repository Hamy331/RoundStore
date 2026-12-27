import './support/env.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { prisma } from '../../src/lib/prisma.js';
import { resetDatabase, seedFixtures } from './support/database.js';
import { MemoryVectorStore } from './support/vector-store.js';
import { listenForListingIndex } from '../../src/features/ai/rag/events/listing-index.listener.js';
import { processIndexBatch, recoverListingIndex } from '../../src/features/ai/rag/events/listing-worker.js';
import { claimNext, retryTask } from '../../src/features/ai/rag/repositories/listing-task.repository.js';
import { publishScheduledListings } from '../../src/features/listings/services/listing-lifecycle.service.js';
import { moderate } from '../../src/features/listings/services/moderation.service.js';
import type { AiProvider } from '../../src/features/ai/shared/ai.type.js';

const store = new MemoryVectorStore();
const provider: AiProvider = {
  embeddingModel: 'test', embed: async () => [1, 2, 3],
  generate: async () => { throw Error('Unexpected chat request'); },
};
const where = { id: 'listing-1' };
const task = () => prisma.aiListingIndexTask.findUnique({ where: { listingId: where.id } });
const index = () => prisma.aiListingIndex.findUnique({ where: { listingId: where.id } });

before(async () => {
  resetDatabase();
  await seedFixtures();
  await prisma.listing.updateMany({ data: { status: 'DRAFT' } });
});
after(async () => { await prisma.$disconnect(); });

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail(`Worker không xử lý sự kiện trong ${timeoutMs} ms`);
}

test('LISTEN nhận tin sau commit, bỏ qua rollback và dọn vector khi tin bị ẩn', async () => {
  assert.equal(await task(), null);
  const pending = await prisma.listing.update({ where, data: { status: 'PENDING', images: ['test.jpg'] } });
  assert.equal(await task(), null);
  const stop = listenForListingIndex(provider, store);
  try {
    await assert.rejects(prisma.$transaction(async tx => {
      await tx.listing.update({ where, data: { status: 'AVAILABLE' } });
      assert.equal(await tx.aiListingIndexTask.count(), 1);
      throw Error('rollback');
    }), /rollback/);
    assert.equal(await task(), null);
    await prisma.$transaction(tx => moderate(tx, 'user-admin', where.id, 'APPROVE', '', pending.updatedAt));
    await waitUntil(async () => !!(await index()));
    const first = (await index())!;
    assert.ok(store.points.has(first.pointId));
    assert.equal(await task(), null);
    await prisma.listing.update({ where, data: { viewCount: { increment: 1 } } });
    assert.equal(await task(), null);
    await prisma.listing.update({ where, data: { price: 500_000 } });
    await waitUntil(async () => !!(await index()) && !store.points.has(first.pointId));
    const second = (await index())!;
    assert.notEqual(first.pointId, second.pointId);
    await prisma.listing.update({ where, data: { status: 'HIDDEN' } });
    await waitUntil(async () => !store.points.has(second.pointId));
    assert.equal(await index(), null);
  } finally {
    await stop();
  }
});

test('tin hẹn ngày chỉ vào hàng đợi khi công khai, worker khôi phục sau thời gian tắt', async () => {
  const now = Date.now();
  await prisma.listing.update({ where, data: { status: 'HIDDEN', startsAt: new Date(now + 1000), expiresAt: new Date(now + 60000) } });
  assert.equal(await task(), null);
  await publishScheduledListings(new Date(now + 2000));
  assert.ok(await task());
  const stop = listenForListingIndex(provider, store);
  try {
    await waitUntil(async () => !!(await index()));
    await prisma.user.update({ where: { id: 'user-seller' }, data: { status: 'BANNED' } });
    assert.equal(await index(), null);
    await prisma.user.update({ where: { id: 'user-seller' }, data: { status: 'ACTIVE' } });
    await waitUntil(async () => !!(await index()));
  } finally {
    await stop();
  }
});

test('một tin chỉ có một worker, retry cũ không hoãn bản mới, dừng sau 3 lần thử lại', async () => {
  await prisma.listing.update({ where, data: { status: 'AVAILABLE', title: 'Bàn mới' } });
  const claims = (await Promise.all([claimNext(), claimNext()])).filter(t => !!t);
  assert.equal(claims.length, 1);
  await prisma.listing.update({ where, data: { title: 'Bàn gỗ mới' } });
  await retryTask(claims[0]);
  assert.equal((await task())?.failures, 0);
  store.failUpsert = true;
  try {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const wait = await processIndexBatch(provider, store);
      assert.equal((await task())?.failures, attempt);
      assert.equal(await index(), null);
      if (attempt < 4) {
        assert.ok(wait && wait > 0);
        await prisma.aiListingIndexTask.updateMany({ data: { runAt: new Date(0) } });
      } else assert.equal(wait, null);
    }
  } finally {
    store.failUpsert = false;
  }
  await recoverListingIndex(provider, store);
  assert.equal((await task())?.runAt, null);
  await prisma.listing.update({ where, data: { price: 800_000 } });
  assert.equal(await processIndexBatch(provider, store), null);
  assert.ok(await index());
  assert.equal(await task(), null);
});

test('tin bị ẩn lúc Gemini đang tạo vector không được công bố', async () => {
  await prisma.listing.update({ where, data: { status: 'AVAILABLE', title: 'Đã bán' } });
  const hiddenDuringEmbed = {
    ...provider, embed: async () => {
      await prisma.listing.update({ where, data: { status: 'HIDDEN' } });
      return [1, 2, 3];
    },
  };
  assert.equal(await processIndexBatch(hiddenDuringEmbed, store), null);
  assert.equal(await index(), null);
  assert.equal(await task(), null);
  assert.equal(store.points.size, 0);
});

test('tự chạy lại sau lỗi embedding, không cần sự kiện mới', async () => {
  let calls = 0;
  const failOnce = {
    ...provider, embed: async () => {
      if (++calls === 1) throw Error('Gemini unavailable');
      return [1, 2, 3];
    },
  };
  await prisma.listing.update({ where, data: { status: 'AVAILABLE', title: 'Mở bán lại' } });
  const stop = listenForListingIndex(failOnce, store);
  try {
    await waitUntil(async () => !!(await index()), 10_000);
    assert.equal(calls, 2);
    assert.equal(await task(), null);
  } finally {
    await stop();
  }
});

test('khởi động với model mới chỉ thêm việc cho tin cần đổi vector', async () => {
  await prisma.listing.update({ where, data: { status: 'AVAILABLE', title: 'Bàn ăn' } });
  await processIndexBatch(provider, store);
  const next = { ...provider, embeddingModel: 'test-v2' };
  await recoverListingIndex(next, store);
  assert.equal(await prisma.aiListingIndexTask.count(), 1);
  assert.equal(await processIndexBatch(next, store), null);
  assert.equal((await index())?.model, next.embeddingModel);
  await recoverListingIndex(next, store);
  assert.equal(await prisma.aiListingIndexTask.count(), 0);
});
