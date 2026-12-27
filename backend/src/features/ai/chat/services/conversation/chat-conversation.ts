import { AppError } from '../../../../../common/errors/app-error.js';
import type { AssistantReply } from '../../chat.type.js';
import type { AiProvider, Content, ListingCard } from '../../../shared/ai.type.js';
import { redact, redactValue } from '../../../../../common/security/redaction.js';
import { runTools, type ToolContext } from '../tools/run-tools.js';
import { localDecision, redirectDecision } from '../guards/input-guard.js';
import { emptyState, type ConversationState } from './chat-memory.js';
import { searchReply, type Catalog } from '../tools/shopping.service.js';
import { NO_EVIDENCE, ownAccount, guardedAnswer, emptyTools, needsLookup, readRedirect, type Evidence } from '../guards/reply-guard.js';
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
    return { state: result.state, text, suggestions, evidence: [], local: true, contents: [turn[0], { role: 'model', parts: [{ text }] }] };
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
  // Cả câu theo mẫu và câu Gemini viết đều lưu cùng dữ liệu đã lọc của lượt này.
  function finish(answer: string, suggestions?: string[]): ConversationResult {
    signal.throwIfAborted();
    const text = ownAccount(answer, evidence);
    turn.push({ role: 'model', parts: [{ text }] });
    return { state, text, suggestions, evidence, contents: redactValue(turn) };
  }

  let callCount = 0;
  for (let round = 0; round < 4; round++) {
    signal.throwIfAborted();
    emit?.({ type: 'status', stage: 'thinking' });

    // 2. Không tra lại nguồn đã trả rỗng trong lượt này. Vẫn cho phép lấy dữ liệu từ nguồn khác.
    const contents = [...history, question, ...turn.slice(1)];
    const empty = emptyTools(evidence);
    const available = declarations.filter(tool => !empty.has(tool.name));
    const mode = round === 3 || callCount >= 6 || !available.length ? 'NONE' : round > 0 && !callCount ? 'ANY' : 'AUTO';
    let answer: Content;
    try {
      answer = await provider.generate(contents, available.length ? available : declarations, signal, mode);
    } catch (error) {
      if (!isProviderRateLimit(error)) throw error;
      const text = await handleRateLimit(context, round, message);
      if (!text) throw error;
      return { state, text, evidence, contents: [turn[0], { role: 'model', parts: [{ text }] }] };
    }
    if (JSON.stringify(answer).length > 32_000) throw new AppError(503, 'AI_OUTPUT_LIMIT', 'Câu trả lời AI vượt giới hạn.');
    const text = answer.parts.filter(part => !part.thought).map(part => part.text ?? '').join('').trim();
    const redirect = readRedirect(text);
    if (redirect === 'unclear' && empty.size) return finish(guardedAnswer('', evidence, message));
    if (redirect) return local(redirectDecision(previous, redirect));

    // 3. Chạy đúng các hàm Gemini đề nghị, rồi gửi lại functionResponse ở vòng sau.
    const calls = answer.parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
    if (calls.length) {
      // Nếu mô hình vẫn yêu cầu đúng các nguồn đã hết dữ liệu, kết thúc ngay bằng dữ liệu sẵn có.
      if (calls.every(call => empty.has(call.name))) return finish(guardedAnswer('', evidence, message));
      callCount += calls.length;
      if (callCount > 6 || mode === 'NONE') throw new AppError(503, 'AI_TOOL_LIMIT', 'Yêu cầu cần quá nhiều thao tác. Bạn thử chia nhỏ câu hỏi nhé.');
      // Chỉ trả bằng mẫu khi cả lượt có đúng một lời gọi tool.
      const tools = await runTools(calls, context, { message: callCount === 1 ? message : undefined });
      if (tools === 'budget') {
        const reply = { text: 'Bạn muốn tìm trong khoảng ngân sách nào? Bạn có thể nói “không giới hạn” hoặc “tìm luôn”.', listings: [], sources: [] };
        return local({ state, reply });
      }
      turn.push(answer, { role: 'user', parts: tools.parts });
      if (tools.reply) return finish(tools.reply.text, tools.reply.suggestions);
      continue;
    }

    // 4. Không dùng lịch sử làm bằng chứng. Thử lại một lần nếu model trả lời suông.
    if (!text || text.length > 8000) throw new AppError(503, 'AI_NO_ANSWER', 'AI chưa tạo được câu trả lời đầy đủ.');
    if (!callCount) {
      if (round === 0 && (previous.pending || needsLookup(message, text))) continue;
      if (round === 0) return local(redirectDecision(previous, 'unclear'));
      return local({ state, reply: { text: NO_EVIDENCE, listings: [], sources: [] } });
    }
    return finish(guardedAnswer(text, evidence, message));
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

  await runTools([{ name: 'search_listings', args }], context, { keywordOnly: true });
  const items = (context.evidence[0]?.data as { items?: ListingCard[] } | undefined)?.items;
  if (!items) return;
  return KEYWORD_SEARCH_NOTICE + '\n' + searchReply(context.state.slots, items).text;
}

type ConversationResult = {
  evidence: Evidence[];
  state: ConversationState;
  text: string;
  contents: Content[];
  local?: boolean;
  suggestions?: string[];
};

type ConversationInput = Pick<ToolContext, 'declarations' | 'execute' | 'signal' | 'emit'> & {
  provider: AiProvider;
  history?: Content[];
  loadContext?: () => Promise<{ history: Content[]; catalog: Catalog }>;
  message: string;
  previous?: ConversationState;
  catalog?: Catalog;
};
