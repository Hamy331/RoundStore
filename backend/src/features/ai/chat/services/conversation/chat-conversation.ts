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

  // 1. Kiểm tra đầu vào trong input-guard.ts. Nếu trả lời được ngay thì dừng ở đây, chưa gọi Gemini.
  const direct = localDecision(previous, message);
  if (direct) return local(direct);

  // 2. Gọi loadContext() do chat.service.ts truyền vào để lấy lịch sử hội thoại và danh mục sản phẩm.
  // Chỉ gửi ngữ cảnh cho Gemini, không lưu lặp danh mục và bộ lọc vào từng lượt.
  const loaded = await input.loadContext?.();
  const history = redactValue(loaded?.history ?? input.history ?? []);
  const catalog = loaded?.catalog ?? input.catalog;
  const question: Content = { role: 'user', parts: [...turn[0].parts] };
  if (input.previous || catalog) {
    // unbranded chỉ để backend chọn câu hỏi tiếp, không gửi cho Gemini.
    const categories = catalog?.map(item => ({ ...item, subcategories: item.subcategories?.map(({ id, name }) => ({ id, name })) }));
    const metadata = JSON.stringify(redactValue({ state: previous, categories }));
    question.parts.unshift({ text: 'Dữ liệu ngữ cảnh (JSON): ' + metadata });
  }
  const evidence: Evidence[] = [];
  const context: ToolContext = { declarations, execute: input.execute, signal, emit, state, catalog, evidence, message };

  // 10. Đây là khai báo hàm. Khi gặp return finish(...), đóng gói câu trả lời và dữ liệu đã lọc
  // rồi trả về chat.service.ts để buildReply() gắn thẻ tin và nguồn trước khi lưu.
  function finish(answer: string, suggestions?: string[]): ConversationResult {
    signal.throwIfAborted();
    const text = ownAccount(answer, evidence);
    turn.push({ role: 'model', parts: [{ text }] });
    return { state, text, suggestions, evidence, contents: redactValue(turn) };
  }
  const finishGuarded = (candidate = '') => finish(guardedAnswer(candidate, evidence, message, state.slots, state.asked));

  // 3. Mỗi vòng gọi Gemini một lần. Tối đa 4 vòng và tổng cộng 6 yêu cầu gọi tool trong một lượt.
  let callCount = 0;
  for (let round = 0; round < 4; round++) {
    signal.throwIfAborted();
    emit?.({ type: 'status', stage: 'thinking' });

    // Từ vòng sau, turn.slice(1) chứa các yêu cầu và kết quả tool của những vòng trước.
    const contents = [...history, question, ...turn.slice(1)];
    // Bỏ các tool đã trả rỗng. Gemini vẫn có thể tra nguồn khác.
    const empty = emptyTools(evidence);
    const available = declarations.filter(tool => !empty.has(tool.name));
    // AUTO cho Gemini tự quyết định có gọi tool hay không, ANY buộc chọn tool, NONE chỉ cho trả lời.
    const mode = round === 3 || callCount >= 6 || !available.length ? 'NONE' : round > 0 && !callCount ? 'ANY' : 'AUTO';
    let answer: Content;
    try {
      // 4. Gửi ngữ cảnh và danh sách tool cho Gemini.
      // Gemini dựa vào câu hỏi, chat-system.md và mô tả tool trong chat-tools.ts để chọn tool.
      // Ctrl + F12 trên generate để xem cách gửi danh sách tool cho Gemini.
      answer = await provider.generate(contents, available.length ? available : declarations, signal, mode); // đi vào GeminiProvider.generate()
    } catch (error) {
      if (!isProviderRateLimit(error)) throw error;
      const text = await handleRateLimit(context, round, message);
      if (!text) throw error;
      return { state, text, evidence, contents: [turn[0], { role: 'model', parts: [{ text }] }] };
    }
    if (JSON.stringify(answer).length > 32_000) throw new AppError(503, 'AI_OUTPUT_LIMIT', 'Câu trả lời AI vượt giới hạn.');
    const text = answer.parts.filter(part => !part.thought).map(part => part.text ?? '').join('').trim();
    const redirect = readRedirect(text);
    if (redirect === 'unclear' && empty.size) return finishGuarded();
    if (redirect) return local(redirectDecision(previous, redirect));

    // 5. Tách các functionCall để biết Gemini muốn gọi tool nào và với tham số gì.
    // Đặt breakpoint ở if bên dưới để xem tên và tham số trong calls.
    // Ví dụ khi hỏi về hoàn xu, calls[0].name có thể là 'search_knowledge', args chứa câu truy vấn.
    // Nếu calls rỗng, bỏ qua khối if và đi tiếp đến bước 9.
    const calls = answer.parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
    if (calls.length) {
      // Nếu mô hình vẫn yêu cầu đúng các nguồn đã hết dữ liệu, kết thúc ngay bằng dữ liệu sẵn có.
      if (calls.every(call => empty.has(call.name))) return finishGuarded();
      callCount += calls.length;
      if (callCount > 6 || mode === 'NONE') throw new AppError(503, 'AI_TOOL_LIMIT', 'Yêu cầu cần quá nhiều thao tác. Bạn thử chia nhỏ câu hỏi nhé.');
      // 6. Backend gọi runTools() trong run-tools.ts để kiểm tra tham số rồi chạy từng tool.
      // Theo run-tools.ts → ctx.execute() → ToolSession.execute() trong chat-tools.ts.
      // runTools() thêm dữ liệu đã lọc vào context.evidence, cũng là mảng evidence ở trên.
      const tools = await runTools(calls, context, { message: callCount === 1 ? message : undefined }); // bắt đầu gọi tool 
      if (tools === 'budget') {
        const reply = { text: 'Bạn muốn tìm trong khoảng ngân sách nào? Bạn có thể nói “không giới hạn” hoặc “tìm luôn”.', listings: [], sources: [] };
        return local({ state, reply });
      }
      // 7. Ghi cả yêu cầu của Gemini (functionCall) và kết quả từ backend (functionResponse) vào turn.
      turn.push(answer, { role: 'user', parts: tools.parts });
      // Nếu backend đã có câu trả lời theo mẫu, chuyển thẳng đến bước 10 và bỏ qua guardedAnswer().
      if (tools.reply) return finish(tools.reply.text, tools.reply.suggestions);
      // 8. Quay lại đầu vòng for để Gemini đọc kết quả tool và trả lời hoặc tra cứu tiếp.
      continue;
    }

    // 9. Gemini trả văn bản. Nếu chưa gọi tool mà câu hỏi cần tra cứu, cho thử lại một lần.
    if (!text || text.length > 8000) throw new AppError(503, 'AI_NO_ANSWER', 'AI chưa tạo được câu trả lời đầy đủ.');
    if (!callCount) {
      if (round === 0 && (previous.pending || needsLookup(message, text))) continue;
      if (round === 0) return local(redirectDecision(previous, 'unclear'));
      return local({ state, reply: { text: NO_EVIDENCE, listings: [], sources: [] } });
    }
    // guardedAnswer() trong reply-guard.ts kiểm tra câu trả lời dựa trên dữ liệu của lượt này.
    return finishGuarded(text);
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

  // Riêng nhánh dự phòng khi Gemini bị giới hạn, backend tự chọn search_listings để tìm theo từ khóa.
  await runTools([{ name: 'search_listings', args }], context, { keywordOnly: true });
  const items = (context.evidence[0]?.data as { items?: ListingCard[] } | undefined)?.items;
  if (!items) return;
  return KEYWORD_SEARCH_NOTICE + '\n' + searchReply(context.state.slots, items, undefined, context.state.asked).text;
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
