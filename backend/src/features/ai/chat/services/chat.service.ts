import { AppError } from '../../../../common/errors/app-error.js';
import type { AssistantEvent, AssistantReply } from '../chat.type.js';
import type { AiProvider } from '../../shared/ai.type.js';
import * as repository from '../repositories/chat.repository.js';
import { configuredProvider } from '../../shared/gemini.provider.js';
import { runConversation } from './conversation/chat-conversation.js';
import { declarations, ToolSession } from './tools/chat-tools.js';
import { citeSources } from './response/citations.js';
import { KEYWORD_SEARCH_NOTICE } from './response/rate-limit-fallback.js';
import { prepareHistory, readState } from './conversation/chat-memory.js';
import { activeCategories } from '../../rag/repositories/category.repository.js';
import { searchReply } from './tools/shopping.service.js';

/** Controller truyền vào một câu hỏi cùng thông tin xác thực và kết nối SSE. */
export type SendMessageInput = {
  userId: string; // Lấy từ JWT đã xác thực
  conversationId: string; // Một cuộc trò chuyện có nhiều lượt hỏi
  requestId: string; // Khi thử lại, app giữ nguyên mã của lượt hỏi
  message: string;
  provider?: AiProvider; // Test có thể truyền provider giả
  emit?: (event: AssistantEvent) => void; // Báo tiến trình về app
  signal?: AbortSignal; // Báo khi app ngắt kết nối
};

/** Bắt đầu ở đây khi trace từ controller.stream(). */
export async function send(input: SendMessageInput): Promise<AssistantReply> {
  // 1. Kiểm tra hội thoại. Nếu lượt này đã lưu, trả ngay kết quả cũ.
  const prepared = await prepareConversation(input);
  if (prepared.cached) return prepared.cached;

  try {
    // 2. Mỗi lượt có một phiên tool gắn với userId đã xác thực. Gemini không cung cấp userId.
    const { userId, provider, message, conversationId, requestId, lease, emit } = prepared;
    const signal = createTurnSignal(input.signal);
    const session = new ToolSession(userId, provider, signal);

    // 3. Theo tiếp runConversation() → runTools() → ToolSession.execute().
    const result = await runConversation({
      provider, message, declarations, signal, emit,
      previous: readState(prepared.state),
      loadContext: async () => {
        const [rows, categories] = await Promise.all([repository.recentTurns(conversationId), activeCategories()]);
        const catalog = categories.map(({ id, name, subcategories }) => ({ id, name, subcategories }));
        return { history: prepareHistory(rows), catalog };
      },
      execute: (name, args, keywordOnly) => session.execute(name, args, keywordOnly),
    });

    // 4. Chỉ gắn thẻ và nguồn cho câu trả lời đã qua kiểm chứng.
    const reply: AssistantReply = result.local
      ? { text: result.text, listings: [], sources: [], ...(result.suggestions && { suggestions: result.suggestions }) }
      : { ...session.reply, ...citeSources(result.text, session.knowledge) };
    if (!result.local && result.state.intent === 'shopping' && session.searched) {
      reply.suggestions = searchReply(result.state.slots, reply.listings).suggestions;
    }
    if (!result.local && session.keywordFallback) {
      reply.text = (KEYWORD_SEARCH_NOTICE + '\n' + reply.text).slice(0, 8000);
    }

    // 5. finish() che dữ liệu nhạy cảm rồi lưu và trả cùng một bản cho SSE.
    signal.throwIfAborted();
    return await repository.finish(conversationId, lease, requestId, message, reply, result.contents, result.state);
  } catch (error) {
    // Lỗi khi xử lý hoặc ghi dữ liệu đều phải giải phóng đúng lượt này.
    return handleConversationError(prepared.conversationId, prepared.lease, error);
  }
}

async function prepareConversation(input: SendMessageInput) {
  const { userId, conversationId, requestId, message, emit } = input;
  // Kiểm tra cấu hình trước khi tính lượt. Chưa gửi câu hỏi cho Gemini ở đây.
  const provider = input.provider ?? configuredProvider();

  const started = await repository.begin(userId, conversationId, requestId, message);
  if (started.cached) return { cached: started.cached };

  // Lượt mới có mã giữ quyền xử lý (lease) và ngữ cảnh đã lưu.
  return { ...started, userId, conversationId, requestId, message, provider, emit };
}

function createTurnSignal(clientSignal?: AbortSignal) {
  // Hủy khi hết 60 giây hoặc khi app đóng kết nối, tùy điều kiện nào đến trước.
  const timeout = AbortSignal.timeout(60_000);
  const signal = AbortSignal.any(clientSignal ? [timeout, clientSignal] : [timeout]);
  signal.throwIfAborted();
  return signal;
}

async function handleConversationError(conversationId: string, lease: string, error: unknown): Promise<never> {
  // Giữ ngữ cảnh cũ để người dùng thử lại và tránh gửi lỗi nội bộ cho app.
  await repository.release(conversationId, lease);
  if (error instanceof AppError) throw error;
  throw new AppError(503, 'AI_UNAVAILABLE', 'AI chưa thể trả lời lúc này. Vui lòng thử lại.');
}

export function listRecent(userId: string, after?: string) {
  return repository.listRecent(userId, after);
}

export function history(userId: string, id: string) {
  return repository.history(userId, id);
}

export function remove(userId: string, id: string) {
  return repository.remove(userId, id);
}
