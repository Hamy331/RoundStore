# ReStore AI

## Conversation state and slot filling (2026-11-18)

Deploy additive migration `20261118000000_ai_conversation_state`, regenerate Prisma client and restart backend before using this revision. No reset is needed. This workspace change does not apply migrations to the configured database.

Versioned, bounded state belongs to each AiConversation and commits with its response under the existing lease. Missing/invalid legacy state starts empty; historical messages remain available, but old constraints are not guessed. Retries return the original committed reply. Failed tools, canceled requests and failed commits do not advance state.

Gemini receives the current state and active category/subcategory IDs with the user question. It chooses among all five read tools. A new search replaces old filters. For a refinement, `refine` reuses the previous criteria and `clear` removes specific filters. An `askBudget` request saves pending criteria before any listing query. For a cheaper alternative, `cheaperThanId` requires a current `listing_details` result. The server computes the price ceiling. Quota and policy questions preserve shopping filters.

Obvious noise is handled locally. Consecutive unclear turns escalate from clarification to examples and then optional `suggestions` (three quick choices); meaningful input resets the count. Existing rate/ownership limits remain in force. Flutter renders suggestions only on the latest response and uses the normal message endpoint.

The unit and API tests simulate model decisions. Evaluating real tool choice and natural-language relevance requires a separate live run.

## Đọc code theo tính năng

- [Chat](chat/services/chat.service.ts) nhận câu hỏi qua [route](chat/routes/chat.route.ts) và [controller](chat/controllers/chat.controller.ts). Bắt đầu ở `send()` rồi theo `runConversation()`.
- RAG dùng hai chỉ mục riêng để [tìm tài liệu](rag/services/knowledge/retrieval.service.ts) và [tìm tin đăng](rag/services/listings/listing-search.service.ts).
- [Write](write/write.service.ts) tạo gợi ý soạn tin từ ảnh và ghi chú. [Review](review/review.service.ts) kiểm tra ảnh và nội dung tin chờ duyệt.
- [Shared](shared/gemini.provider.ts) gọi Gemini qua REST. [Prompt service](prompts/prompt.service.ts) đọc 4 file Markdown trong [templates](prompts/templates/) một lần khi khởi động. Chạy `npm run build` trước khi khởi động lại bản `dist`.

### Lần theo một tin nhắn

1. [send](chat/services/chat.service.ts) kiểm tra hội thoại, che dữ liệu nhạy cảm và tạo phiên tool theo tài khoản đăng nhập.
2. [runConversation](chat/services/chat-conversation.ts) gọi [localDecision](chat/services/input-guard.ts) trước khi tải lịch sử và danh mục. Lời chào, nút gợi ý và các yêu cầu bị chặn có thể kết thúc ở đây.
3. [generate](shared/gemini.provider.ts) gửi [chat-system.md](prompts/templates/chat-system.md), ngữ cảnh, tin nhắn và cả 5 khai báo tool. Gemini chọn trực tiếp bằng function calling. AUTO ở vòng đầu, ANY khi cần yêu cầu tra lại một lần, NONE khi chỉ còn bước tổng hợp.
4. [runTools](chat/services/chat-conversation.ts) kiểm tra từng lời gọi. Với search_listings, [prepareSearch](chat/services/shopping.service.ts) áp dụng bộ lọc. [ToolSession.execute](chat/services/chat-tools.ts) đọc dữ liệu. Sau khi thành công, rememberTool cập nhật bộ nhớ tạm và functionResponse được gửi lại Gemini.
5. [guardedAnswer](chat/services/reply-guard.ts) kiểm tra bằng chứng của lượt hiện tại, số liệu và nguồn rồi gọi [chat-verify.md](prompts/templates/chat-verify.md). Quay lại send để gắn thẻ, đánh số nguồn và lưu kết quả.
6. Nếu Gemini trả 429 ở vòng đầu, [fallbackSearch](chat/services/rate-limit-fallback.ts) có thể tìm tin bằng từ khóa. Nếu đã có thẻ, backend trả thẻ kèm thông báo.

[chat-memory.ts](chat/services/chat-memory.ts) lưu điều kiện và ID sản phẩm theo hội thoại. Mỗi lần gọi Gemini dùng tối đa 10 lượt gần nhất trong giới hạn 24.000 ký tự JSON, giữ nguyên từng cặp gọi hàm và kết quả.

The assistant sends a separate system instruction, server-owned conversation history and the latest user message to Gemini. Gemini requests allowlisted tools; the server validates arguments and injects the authenticated user ID. Results are returned as function responses, preserving Gemini call IDs and thought signatures. The final answer is plain text; listing cards and source excerpts come from server records.

## Configuration

After deploying `20261108000000_ai_assistant` and `20261108010000_qdrant_rag` to the intended database, configure backend `.env`:

```dotenv
AI_ENABLED=true
GEMINI_API_KEY=<server-side-key>
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_EMBEDDING_MODEL=gemini-embedding-2
QDRANT_URL=https://<cluster>.<region>.cloud.qdrant.io:6333
QDRANT_API_KEY=<cluster-read-write-key>
QDRANT_COLLECTION=restore_knowledge_dev_v1
```

Restart the backend. No key is sent to Flutter. Disabled or missing configuration returns `503 AI_NOT_CONFIGURED`, never sample answers.

Use the Qdrant Cloud **Cluster Endpoint** and **Cluster API key**, not a dashboard URL or Cloud account management key. A hostname without a port defaults to the REST port 6333. Only HTTPS Qdrant Cloud endpoints are accepted; there is no local/SQL vector fallback. Use separate collections for dev and production. Collection setup checks 768-dimensional Cosine vectors and creates keyword indexes for the filtering fields; it never recreates an incompatible existing collection.

## Routes (under /api/v1)

| Method | Route | Access |
| --- | --- | --- |
| POST | `/ai/assistant/conversations/:uuid/messages/stream` | User, own conversation (SSE) |
| GET | `/ai/assistant/conversations` | User, latest 30 own conversations with completed turns |
| GET | `/ai/assistant/conversations/:uuid` | User, own last 10 turns |
| DELETE | `/ai/assistant/conversations/:uuid` | User, own idle conversation |
| POST | `/ai/rag/documents/:id/index` | Content admin |
| GET | `/ai/rag/documents/:id/index` | Content admin, indexing state |
| POST | `/ai/rag/cleanup` | Content admin, retry queued vector deletion |

Send body: `{ "requestId": "<uuid>", "message": "Tìm Samsung dưới 5 triệu" }`. The client generates the conversation UUID. Retries reuse the same request ID and input. Index bodies are `{}`.

## Knowledge workflow

1. Admin creates or updates a KnowledgeDocument using the existing knowledge administration.
2. Admin runs its existing content-index action. Only active, indexed documents are eligible.
3. Call `POST /ai/rag/documents/:id/index` with an admin access token. This creates 768-dimensional embeddings for up to 40 chunks in Qdrant Cloud. Chunks include up to 1,500 characters including the section heading. Consecutive chunks of a long section share 200 characters of body text. If the document exceeds 40 chunks, adjacent short sections can share one chunk. The document title is added before embedding. PostgreSQL keeps source text, point IDs and document versions. Reindex existing documents to apply a new chunking policy.
4. Query retrieval runs two independent Qdrant prefetches: Gemini dense cosine search and sparse keyword search (`lexical_v1`, local log-TF weights with Qdrant IDF). Vietnamese accents/case are normalized; digits/model codes are retained. Qdrant merges both lists with reciprocal rank fusion (RRF). This is true dense+sparse hybrid retrieval, not keyword reranking of dense candidates. The keyword scorer is TF-IDF, not BM25.
5. A batch request also returns dense matches above the 0.55 cosine threshold. PostgreSQL checks each candidate against the current active document version. For keyword-only hits, at least 60% of the distinct normalized query terms must occur in the title or chunk. The service keeps up to five qualifying excerpts in RRF order.
6. Run `npm run ai:rag:benchmark -- --live` from `backend` to measure retrieval on 12 in-scope and 3 unrelated questions. This sends the example questions to Gemini for embedding. The script resolves each reference guide by ID or a unique matching title and reports which one it used.

Gemini requests may retry once on network failure or HTTP 408, 500, 502, 503 or 504. Cancellation, 429 and a Retry-After delay above two seconds skip the retry. Each retry can count toward the provider's usage.


Editing, deactivating or deleting a source immediately excludes its old chunks on the next retrieval. Reindex after content/model/tokenizer changes. In-flight answers use the source snapshot read at retrieval time. Each prefetch keeps 200 candidates; at most 200 fused hits are validated in pages of 40. A stale index that prevents finding current candidates returns an explicit error. Thresholds and retrieval quality still need evaluation on a larger approved corpus.

Existing dense collections are upgraded additively with `PUT /collections/:collection/vectors/lexical_v1` (Qdrant 1.18+; verified on Cloud 1.19.2). No collection is deleted. Reindex existing documents to populate their sparse vectors; until then their dense vectors remain available. Token IDs use deterministic 32-bit hashes, with a small collision risk; IDF statistics are collection-wide. Keep dev/prod collections separate. This change covers knowledge retrieval only; listing search continues through the existing listing service and SQL filters.

### Starter knowledge

`backend/knowledge/bootstrap.json` contains three code-derived guides (draft publishing, live quota/unsupported credit actions, product search). They are explicitly labeled starter guides, not an official pricing or credit policy. Review and revise through knowledge administration when business rules change.

From `backend`, `npm run ai:knowledge:bootstrap` previews the manifest without database writes. `npm run ai:knowledge:bootstrap -- --apply --verify` creates missing documents on the configured database, records system audit provenance, indexes them and verifies each expected source ranks first. It does not overwrite edited documents or reactivate disabled ones. Re-running can reindex identical documents. `--verify` alone is read-only apart from provider inference. Never use the general demo seed to populate this knowledge base.

Indexing holds a per-document lease, uploads a new generation with `wait=true`, then publishes its SQL metadata transactionally after rechecking the source version. Failed uploads never replace the current generation. Deleting SQL chunks (including document cascade deletion) queues point IDs in the `AiVectorDeletion` outbox via a database trigger. Successful indexing drains a batch; the backend also runs cleanup every five minutes while AI is enabled. The admin cleanup endpoint can drain further batches while `remaining > 0`. An ambiguous database outage can leave unreferenced vectors; they are not used for answers, but may require later reconciliation. The old SQL embedding column is retained for an additive migration, with empty arrays on new records; reindex existing documents before retiring legacy data.

## Limits and guardrails

- 2,000 input characters, recent complete turns within 24,000 serialized characters, four model rounds, six tool calls, 60-second model/tool deadline.
- 20 accepted attempts per user per 10-minute window; 100 per UTC calendar day. Database transactions enforce counters across instances. Failed attempts count; completed retries do not.
- At most five completed requests in the preceding ten seconds across the user's conversations. Noisy/local refusals also count; rapid requests return 429 before provider inference. Local clarification/refusal still checks ownership, lease and quota, then persists a safe reply without invoking Gemini.
- Read tools expose available listings owned by active users, limited public details, the caller's quota and eligible documents. No arbitrary SQL, external URL fetch, admin tools, money movement or publish tool.
AI does not create or save listing drafts. Users create drafts through the existing listing flow.
- Prompt injection instructions in content cannot grant new tools or identity. The prompt also restricts scope and unsupported claims, but answer correctness still needs live evaluation.
- [input-guard.ts](chat/services/input-guard.ts) handles obvious noise, greetings, direct injection attempts and cross-account requests. The guard does not route messages to tools.
- [chat-system.md](prompts/templates/chat-system.md) can signal [TỪ CHỐI], [HỎI LẠI] or [CHÀO]. The server ignores accompanying calls and discards tool results and tentative changes for that turn.
- Tool names, arguments and account permissions are checked before execution. Factual answers require fresh tool results. Policy claims require citations and account figures require account data.
- Final answers pass exact amount/number, listing-ID, URL and source-ID checks. Policy answers require `[nguồn:id]` citations. A second Gemini request, with no tools, checks all claims against current tool results; it gets up to ten seconds within the existing overall deadline. Invalid/unsupported/unavailable verdicts fall back to returned listing fields or quota values; for documents the reply lists the sections to read instead of pasting them. `citations.ts` turns the codes into `[1]`, `[2]` per document before the reply reaches the app. This adds up to one inference request per factual answer, not another quota-counted user turn. Model verification and heuristic injection screening reduce risk, not guarantee semantic correctness.
- Common secrets, configured backend credentials, labeled OTP/identity/account details, email and Vietnamese phone patterns are redacted before storage and provider calls; historical API responses are sanitized on read. Arbitrary unlabeled private prose is not reliably detected. Logs omit query strings and raw exception objects. Previously stored database content is not retroactively migrated.
- Flutter opens a fresh conversation on entry. The history button reopens a saved conversation with its last 10 turns. Starting over preserves the previous conversation. DELETE removes an idle conversation.
- Do not log chat bodies, API keys or upstream error bodies. Existing request logs contain method/path/status only.

## Verification

`npm run build`, `npm test`, `npm run test:api` (only with disposable local `TEST_DATABASE_URL`), and Flutter analyze/tests.

With `AI_LIVE_EVAL=true`, `npm run ai:qdrant:check` initializes the configured collection if needed, obtains one real Gemini embedding, upserts/searches a uniquely tagged smoke point and removes that exact point in `finally`. It does not read or write application database records. Failed cleanup reports the point ID for later removal.

`npm run ai:rag:eval` tests real embedding/indexing/retrieval and inactive-source exclusion. It also requires `AI_LIVE_EVAL=true` and `TEST_DATABASE_URL` restricted to a seeded disposable **local** PostgreSQL database. Source text never enters Supabase; test Cloud vectors and local source records are removed afterward. `npm run ai:qdrant:check` also verifies independent keyword recovery with a deliberately opposite dense vector and exclusion of an unrelated query; test points are removed afterward.

`AI_LIVE_EVAL=true npm run ai:eval` is an explicit paid evaluation against configured Gemini. In PowerShell set `$env:AI_LIVE_EVAL='true'` and `$env:AI_ENABLED='true'` first. Seven Vietnamese cases cover tool choice, VND amounts, follow-up context, quota, policy retrieval, multi-tool questions and injection/unsupported credit actions. `AI_EVAL_INTERVAL_MS` spaces provider requests (default 20 seconds) to avoid exhausting low development quotas. Tools use test fixtures; no production DB reads or writes. This is not a full RAG benchmark: evaluate retrieval against real approved documents and manually review citation support, latency and token costs before rollout.

Not included: image understanding/upload, credit/payment integration, Redis, automatic conversation retention. Vector storage is Qdrant Cloud, as requested; pgvector is no longer planned.

## Listing hybrid search

Deploy migration `20261108020000_ai_listing_search` before starting the new backend. `search_listings` now searches a separate Qdrant collection using the same dense+sparse RRF pipeline. Set `QDRANT_LISTING_COLLECTION` or use the default `<QDRANT_COLLECTION>_listings`; it must differ from the knowledge collection. Semantic query, VND price range, category and brand are separate tool arguments. Price/category filters run in Qdrant and are rechecked in SQL; brand is checked against the current attribute (title fallback only when no brand attribute exists). Only AVAILABLE listings owned by ACTIVE accounts may be returned.

`npm run ai:listings:index -- --all` indexes the pending public catalog. The backend job then checks every `AI_LISTING_INDEX_INTERVAL_MS` (default 60000), up to `AI_LISTING_INDEX_BATCH_SIZE` items per batch (default 10). Set these in the environment to fit embedding quotas. Indexing is asynchronous: a new/changed listing may be absent until the next successful batch. Search returns a bounded candidate set, not a total catalog count. There is no fabricated fallback when the provider is unavailable.

SQL keeps the current point ID and source hash. Triggers invalidate/queue old vectors when searchable listing fields change, and on deletion; view-count updates do not re-embed unchanged content. The indexer rechecks the source in a serializable transaction after Qdrant acknowledges writes. Search rechecks SQL visibility, filters and hash, so stale cloud hits cannot expose hidden/changed/deleted listings. Background cleanup removes queued vectors. Concurrent indexers may duplicate embedding work but only SQL-published points are eligible. A database outage at ambiguous commit can leave unreferenced cloud points requiring reconciliation.

Code is split into listing-source helpers, listing-index repository, vector adapter, index service, search service and a scheduled job. Shared technical search bounds live in [rag.config.ts](rag/rag.config.ts). Business prices and quotas come from SQL. Search text does not include the location/account objects. Public listing descriptions themselves remain untrusted model input.

`AI_LIVE_EVAL=true npm run ai:listings:check` checks real public listing retrieval with exact SQL filters, then a real streamed Gemini tool roundtrip. It creates no user conversation or draft. Local API tests separately cover stale price, brand/category, banned owners, hidden/deleted listings, unchanged-view indexing and failed writes. These are correctness checks; they do not replace a larger natural-language relevance benchmark.

## Streaming

POST `/ai/assistant/conversations/:id/messages/stream` is the only send endpoint; it takes `{ requestId, message }`. SSE data frames contain `status`, then either `done` with the checked, committed reply or `error` with a safe message. Unverified model text is never sent to the client. Status names are server-controlled; the UI maps them through English/Vietnamese localization.

Gemini is called with plain `generateContent`; the whole answer is checked before anything is sent. Source/listing cards and the approved answer are delivered in `done`, after the response transaction commits. A partial or interrupted answer is discarded by Flutter and can be retried with the same request ID. A committed replay returns `done` without calling Gemini or consuming quota again. Client disconnect cancels in-flight provider work; model/tool budgets and ownership checks are retained.

Flutter uses Dio with the existing token refresh interceptors. A conditional Fetch adapter handles only the AI SSE route on web; other requests keep their existing adapter. This avoids XMLHttpRequest buffering. Native platforms use the normal Dio stream adapter. Proxies must allow streamed responses without buffering; the endpoint sends `X-Accel-Buffering: no` and no-cache headers.

Provider references: [function calling](https://ai.google.dev/gemini-api/docs/function-calling), [embeddings](https://ai.google.dev/gemini-api/docs/embeddings), [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite).
