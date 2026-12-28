import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { GeminiProvider } from '../../../../../src/features/ai/shared/gemini.provider.js';
import { inspectListing } from '../../../../../src/features/ai/review/review.service.js';
import { readReviewImages, verdictOf } from '../../../../../src/features/listings/services/ai-review.service.js';

const JPEG = { mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) };
const signal = () => AbortSignal.timeout(5000);

/** Provider giả trả [value] làm JSON của AI; gom body các lượt gọi */
function fake(value: unknown) {
  const bodies: {
    generationConfig: { responseJsonSchema: { required: string[] } };
    systemInstruction: { parts: { text: string }[] };
    contents: { parts: { inlineData?: { data: string }; text?: string }[] }[];
  }[] = [];
  const provider = new GeminiProvider('test-key', (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify(value) }] } }] });
  }) as typeof fetch);
  return { provider, bodies };
}

const answer = { title: 'Máy giặt cửa trước', description: 'Máy giặt màu xám.', condition: 'USED_GOOD', prohibited: false,
  photoChecks: ['MATCH'], reason: '' };
const context = { category: 'Thú cưng', title: 'Tủ lạnh đời mới', description: 'Tủ lạnh còn mới' };

test('inspection: photos of another item than the title is a mismatch, not auto-approvable', async () => {
  const { provider, bodies } = fake({ ...answer, mismatch: true, reason: 'Ảnh là máy giặt, tiêu đề ghi tủ lạnh, danh mục Thú cưng.' });
  const result = await inspectListing(provider, [JPEG], context, signal());
  assert.equal(result?.mismatch, true);
  assert.equal(result?.reason, 'Ảnh là máy giặt, tiêu đề ghi tủ lạnh, danh mục Thú cưng.');
  assert.equal(verdictOf(result), 'MISMATCH');
  assert.ok(bodies[0].generationConfig.responseJsonSchema.required.includes('mismatch'));
});

test('inspection: matching photos stay OK and drop the reason', async () => {
  const { provider } = fake({ ...answer, mismatch: false, reason: 'thừa' });
  const result = await inspectListing(provider, [JPEG], context, signal());
  assert.equal(result?.mismatch, false);
  assert.equal(result?.reason, '');
  assert.equal(verdictOf(result), 'OK');
});

test('inspection: prohibited wins over mismatch; a missing verdict needs manual review', async () => {
  const banned = await inspectListing(fake({ ...answer, prohibited: true, mismatch: true, reason: 'Ảnh có súng.' }).provider, [JPEG], context, signal());
  assert.equal(banned?.mismatch, false);
  assert.equal(verdictOf(banned), 'SUSPECT');
  const old = await inspectListing(fake(answer).provider, [JPEG], context, signal());
  assert.equal(verdictOf(old), 'UNKNOWN');
  assert.equal(verdictOf(null), 'UNKNOWN');
});

const urls = Array.from({ length: 6 }, (_, i) => `/api/v1/listings/media/${String(i).padStart(36, '0')}.png`);

test('all six photos are compared in one request and a separate item in the last photo blocks approval', async () => {
  const reason = 'Ảnh 6 là xe đạp bán riêng.';
  const { provider, bodies } = fake({ ...answer, mismatch: false, reason,
    photoChecks: [...Array(5).fill('MATCH'), 'DIFFERENT'] });
  const images = urls.map((url) => ({ ...JPEG, data: Buffer.from(url) }));
  const result = await inspectListing(provider, images, context, signal());
  assert.equal(bodies.length, 1);
  const parts = bodies[0].contents[0].parts;
  assert.deepEqual(parts.slice(0, -1).map(p => Buffer.from(p.inlineData!.data, 'base64').toString()), urls);
  assert.deepEqual(JSON.parse(parts.at(-1)!.text!).photoNumbers, [1, 2, 3, 4, 5, 6]);
  assert.match(bodies[0].systemInstruction.parts[0].text, /one bundle sold together/);
  assert.equal(verdictOf(result), 'MISMATCH');
  assert.equal(result?.reason, reason);
});

test('a full set can pass, but missing, uncertain or prohibited photos cannot', async () => {
  const check = async (photoChecks?: string[]) => {
    const { provider } = fake({ ...answer, mismatch: false, photoChecks });
    return verdictOf(await inspectListing(provider, Array(6).fill(JPEG), context, signal()));
  };
  const first = Array(5).fill('MATCH');
  assert.equal(await check([...first, 'MATCH']), 'OK');
  assert.equal(await check([...first, 'PROHIBITED']), 'SUSPECT');
  assert.equal(await check([...first, 'UNCLEAR']), 'UNKNOWN');
  assert.equal(await check(first), 'UNKNOWN');
  assert.equal(await check(), 'UNKNOWN');
});

test('six large images fit the review budget without dropping the last photos', async () => {
  const data = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: 'white' } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(data.length * 6 > 8 * 1024 * 1024);
  const images = await readReviewImages(urls, async () => data);
  assert.deepEqual(images.map(img => img.position), [1, 2, 3, 4, 5, 6]);
  assert.ok(images.every(img => img.mimeType === 'image/jpeg'));
  assert.ok(images.reduce((sum, img) => sum + img.data.length, 0) <= 8 * 1024 * 1024);
});

test('an unreadable photo preserves later photo numbers and prevents auto-approval', async () => {
  const images = await readReviewImages(urls, async (_, name) => urls[1].endsWith(name) ? null : JPEG.data);
  assert.deepEqual(images.map(img => img.position), [1, 3, 4, 5, 6]);
  const { provider } = fake({ ...answer, mismatch: false, photoChecks: Array(5).fill('MATCH') });
  const result = await inspectListing(provider, images, context, signal());
  assert.equal(verdictOf(result, images.length === urls.length), 'UNKNOWN');
});
