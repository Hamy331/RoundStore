import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../../../../../src/common/security/redaction.js';
import { GeminiProvider } from '../../../../../src/features/ai/shared/gemini.provider.js';

const success = () => Response.json({ embedding: { values: Array(768).fill(1) } });
const invalidKey = () => Response.json({ error: { details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 });

/** Provider có hai key riêng cho từng test (trạng thái nghỉ dùng chung cả tiến trình), ghi lại key của mỗi lần gọi */
function setup(name: string, reply: (key: 'main' | 'backup') => Response) {
  const used: string[] = [];
  const provider = new GeminiProvider(`${name}-main`, async (_url, init) => {
    const key = new Headers(init?.headers).get('x-goog-api-key') === `${name}-main` ? 'main' : 'backup';
    used.push(key);
    return reply(key);
  }, `${name}-backup`);
  return { used, embed: () => provider.embed('tin', AbortSignal.timeout(5000)) };
}

test('a rate-limited, denied or invalid main key falls over to the backup key, then rests', async () => {
  for (const [name, failure] of [
    ['quota', () => new Response(null, { status: 429 })],
    ['denied', () => new Response(null, { status: 403 })],
    ['invalid', invalidKey],
  ] as const) {
    const { used, embed } = setup(name, key => key === 'main' ? failure() : success());
    assert.equal((await embed()).length, 768);
    assert.deepEqual(used, ['main', 'backup']);
    await embed();
    assert.deepEqual(used, ['main', 'backup', 'backup'], 'key chính đang nghỉ thì không gọi lại');
  }
});

test('the main key is used again after its rest', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let limited = true;
  const { used, embed } = setup('rest', key => key === 'main' && limited ? new Response(null, { status: 429 }) : success());
  await embed();
  limited = false;
  t.mock.timers.tick(61_000);
  await embed();
  assert.deepEqual(used, ['main', 'backup', 'main']);
});

test('a bad request is not repeated with the backup key', async () => {
  const { used, embed } = setup('bad', () => new Response('bad schema', { status: 400 }));
  await assert.rejects(embed(), { code: 'AI_PROVIDER_REQUEST_INVALID' });
  assert.deepEqual(used, ['main']);
});

test('when both keys fail each is tried once and a quota error wins', async () => {
  for (const [name, main, backup] of [['both1', 429, 403], ['both2', 403, 429]] as const) {
    const { used, embed } = setup(name, key => new Response(null, { status: key === 'main' ? main : backup }));
    await assert.rejects(embed(), { code: 'AI_PROVIDER_RATE_LIMIT' });
    assert.deepEqual(used, ['main', 'backup']);
  }
});

test('the backup key is redacted', () => {
  const old = process.env.GEMINI_API_KEY_BACKUP;
  process.env.GEMINI_API_KEY_BACKUP = 'backup-secret-value';
  try { assert.equal(redact('x backup-secret-value y'), 'x [REDACTED] y'); }
  finally { if (old === undefined) delete process.env.GEMINI_API_KEY_BACKUP; else process.env.GEMINI_API_KEY_BACKUP = old; }
});
