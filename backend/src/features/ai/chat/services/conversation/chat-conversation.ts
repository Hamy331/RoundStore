import { AppError } from '../../../../../common/errors/app-error.js';
import type { AssistantEvent, AssistantReply } from '../../chat.type.js';
import type { AiProvider, Content, Declaration, ListingCard, Part } from '../../../shared/ai.type.js';
import { redact, redactValue } from '../../../../../common/security/redaction.js';
import { containsInstruction } from '../../../shared/ai-guard.js';
import { localDecision, redirectDecision } from '../guards/input-guard.js';
import { emptyState, rememberTool, type ConversationState } from './chat-memory.js';
import { prepareSearch, searchReply, type Catalog } from '../tools/shopping.service.js';
import { NO_EVIDENCE, guardedAnswer, readRedirect, type Evidence } from '../guards/reply-guard.js';
import { detailsArgs } from '../../chat.validator.js';
import { validateTool } from '../tools/chat-tools.js';
import { fallbackSearch, KEYWORD_SEARCH_NOTICE, foundListingCount, foundListingsReply, isProviderRateLimit } from '../response/rate-limit-fallback.js';

export async function runConversation(input: ConversationInput): Promise<ConversationResult> {
  const { provider, declarations, signal, emit } = input;
  signal.throwIfAborted();
  // Che câu hỏi trước khi kiểm tra đầu vào, tìm kiếm hoặc gửi cho Gemini.
  const message = redact(input.message);
  const previous = input.previous ?? emptyState();
  const state = structuredClone(previous);
  const turn: Content[] = [{ role: 'user', parts: [{ text: message }] }];

  // Phản hồi tại chỗ chỉ lưu cặp hỏi đáp. Bỏ mọi kết quả tool nếu Gemini từ chối hoặc hỏi lại.
  function local(result: { state: ConversationState; reply: AssistantReply }): ConversationResult {
    const { text, suggestions } = result.reply;
    return { state: result.state, text, suggestions, local: true, contents: [turn[0], { role: 'model', parts: [{ text }] }] };
  }
  const direct = localDecision(previous, message);
  if (direct) return local(direct);

  // 1. Ngữ cảnh chỉ gửi cho Gemini, không lưu lặp danh mục và bộ lọc vào từng lượt.
  const loaded = await input.loadContext?.();
  const history = redactValue(loaded?.history ?? input.history ?? []);
  const catalog = loaded?.catalog ?? input.catalog;
  const question: Content = { role: 'user', parts: [...turn[0].parts] };
  if (input.previous || catalog) {
    const metadata = JSON.stringify(redactValue({ state: previous, categories: catalog }));
    question.parts.unshift({ text: 'Dữ liệu ngữ cảnh (JSON): ' + metadata });
  }
  const evidence: Evidence[] = [];
  const context: ToolContext = { declarations, execute: input.execute, signal, emit, state, catalog, evidence };
  let callCount = 0;
  let forceTool = false;
  for (let round = 0; round < 4; round++) {
    signal.throwIfAborted();
    emit?.({ type: 'status', stage: 'thinking' });

    // 2. Gemini tự chọn trong cả 5 tool. Vòng cuối chỉ được tổng hợp câu trả lời.
    const contents = [...history, question, ...turn.slice(1)];
    const mode = round === 3 || callCount >= 6 ? 'NONE' : forceTool ? 'ANY' : 'AUTO';
    let answer: Content;
    try {
      answer = await provider.generate(contents, declarations, signal, mode);
    } catch (error) {
      if (!isProviderRateLimit(error)) throw error;
      const text = await handleRateLimit(context, round, message);
      if (!text) throw error;
      return { state, text, contents: [turn[0], { role: 'model', parts: [{ text }] }] };
    }
    if (JSON.stringify(answer).length > 32_000) throw new AppError(503, 'AI_OUTPUT_LIMIT', 'Câu trả lời AI vượt giới hạn.');
    const text = answer.parts.filter(part => !part.thought).map(part => part.text ?? '').join('').trim();
    const redirect = readRedirect(text);
    if (redirect) return local(redirectDecision(previous, redirect));

    // 3. Chạy đúng các hàm Gemini đề nghị, rồi gửi lại functionResponse ở vòng sau.
    const calls = answer.parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
    if (calls.length) {
      callCount += calls.length;
      if (callCount > 6 || mode === 'NONE') throw new AppError(503, 'AI_TOOL_LIMIT', 'Yêu cầu cần quá nhiều thao tác. Bạn thử chia nhỏ câu hỏi nhé.');
      const parts = await runTools(calls, context);
      if (parts === 'budget') {
        const reply = { text: 'Bạn muốn tìm trong khoảng ngân sách nào? Bạn có thể nói “không giới hạn” hoặc “tìm luôn”.', listings: [], sources: [] };
        return local({ state, reply });
      }
      turn.push(answer, { role: 'user', parts });
      forceTool = false;
      continue;
    }

    // 4. Không dùng lịch sử làm bằng chứng. Thử lại một lần nếu model trả lời suông.
    if (!text || text.length > 8000) throw new AppError(503, 'AI_NO_ANSWER', 'AI chưa tạo được câu trả lời đầy đủ.');
    if (!callCount && !forceTool) {
      forceTool = true;
      continue;
    }
    const checked = ownAccount(await guardedAnswer(provider, message, text, evidence, signal), evidence);
    turn.push({ role: 'model', parts: [{ text: checked }] });
    return { state, text: checked, contents: redactValue(turn) };
  }
  throw new AppError(503, 'AI_TOOL_LIMIT', 'AI chưa hoàn thành yêu cầu.');
}

// Gemini bị giới hạn sau khi tra cứu thì trả thẻ đã có.
// Nếu chưa gọi tool nào, chỉ thử tìm từ khóa trong SQL cho câu hỏi mua sắm.
async function handleRateLimit(context: ToolContext, round: number, message: string) {
  const count = foundListingCount(context.evidence);
  if (count) return foundListingsReply(count);
  if (round !== 0) return;
  const args = fallbackSearch(context.state, message);
  if (!args) return;

  await runTools([{ name: 'search_listings', args }], { ...context, keywordOnly: true });
  const items = (context.evidence[0]?.data as { items?: ListingCard[] } | undefined)?.items;
  if (!items) return;
  return KEYWORD_SEARCH_NOTICE + '\n' + searchReply(context.state.slots, items).text;
}

/** Hạn mức và thống kê luôn là của người đang hỏi. Nói rõ điều đó, phòng khi câu hỏi nhắc tới người khác. */
function ownAccount(text: string, evidence: Evidence[]): string {
  const personal = evidence.some(e => e.tool === 'my_quota' || e.tool === 'my_seller_insights');
  if (!personal || text === NO_EVIDENCE || /tài khoản của bạn/i.test(text.split('\n')[0])) return text;
  return `Theo tài khoản của bạn:\n${text}`;
}

type ConversationResult = {
  state: ConversationState;
  text: string;
  contents: Content[];
  local?: boolean;
  suggestions?: string[];
};

type ConversationInput = {
  provider: AiProvider;
  history?: Content[];
  loadContext?: () => Promise<{ history: Content[]; catalog: Catalog }>;
  message: string;
  previous?: ConversationState;
  catalog?: Catalog;
  declarations: Declaration[];
  execute: (name: string, args: unknown, keywordOnly?: boolean) => Promise<unknown>;
  signal: AbortSignal;
  emit?: (event: AssistantEvent) => void;
};

type ToolContext = Pick<ConversationInput, 'declarations' | 'execute' | 'signal' | 'emit'> & {
  evidence: Evidence[];
  keywordOnly?: boolean;
  state: ConversationState;
  catalog?: Catalog;
};

const stages = { search_listings: 'searching_listings', listing_details: 'reading_listings', search_knowledge: 'searching_knowledge', my_quota: 'reading_quota' } as const;

/** functionCall là đề nghị từ Gemini. Backend kiểm tra quyền, chạy công cụ rồi ghép functionResponse theo đúng ID. */
async function runTools(calls: NonNullable<Part['functionCall']>[], context: ToolContext): Promise<Content['parts'] | 'budget'> {
  const { declarations, execute, signal, emit, evidence } = context;
  const parts: Content['parts'] = [];
  for (const call of calls) {
    signal.throwIfAborted();
    let response: unknown;
    try {
      if (!declarations.some(tool => tool.name === call.name)) throw new AppError(400, 'AI_TOOL_NOT_ALLOWED', 'Công cụ không được phép.');
      // Kiểm tra lại bằng Zod trước khi báo tiến trình và gọi ToolSession.execute().
      let args = redactValue(call.args);
      let slots: ConversationState['slots'] | undefined;
      if (call.name === 'search_listings') {
        const plan = prepareSearch(context.state, args, context.catalog, evidence);
        slots = plan.slots;
        args = plan.search;
        if (plan.askBudget && calls.length === 1 && !evidence.length) {
          Object.assign(context.state, { intent: 'shopping', pending: 'budget', slots, results: [], selected: [], unclearCount: 0 });
          return 'budget';
        }
      } else {
        args = validateTool(call.name, args);
      }
      if (call.name === 'listing_details') {
        const known = new Set([...context.state.results, ...context.state.selected]);
        const { ids } = detailsArgs.parse(args);
        if (ids.some(id => !known.has(id))) throw new AppError(400, 'UNKNOWN_LISTING', 'Chỉ chọn tin đã hiển thị.');
      }
      if (Object.hasOwn(stages, call.name)) emit?.({ type: 'status', stage: stages[call.name as keyof typeof stages] });
      const data = redactValue(await execute(call.name, args, context.keywordOnly)) as Record<string, unknown>;
      // Loại các chỉ dẫn lẫn trong tin đăng hoặc tài liệu trước khi đưa cho Gemini.
      if (data && typeof data === 'object') {
        for (const key of ['items', 'sources']) if (Array.isArray(data[key])) {
          data[key] = (data[key] as unknown[]).filter(item => !containsInstruction(JSON.stringify(item)));
        }
      }
      // Bộ nhớ chỉ thay đổi sau khi hàm thành công. send() lưu cùng câu trả lời.
      rememberTool(context.state, call.name, data, slots);
      evidence.push({ tool: call.name, data });
      response = { result: data };
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
      response = { error: { code: error.code, message: error.message } };
    }
    parts.push({ functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response } });
  }
  return parts;
}
