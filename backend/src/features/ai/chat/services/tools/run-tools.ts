import { AppError } from '../../../../../common/errors/app-error.js';
import { redact, redactValue } from '../../../../../common/security/redaction.js';
import { parse } from '../../../../../common/validation/schemas.js';
import { containsInstruction } from '../../../shared/ai-guard.js';
import type { Declaration, ListingCard, Part, Source } from '../../../shared/ai.type.js';
import type { AssistantEvent } from '../../chat.type.js';
import { detailsArgs, quotaArgs } from '../../chat.validator.js';
import { rememberTool, type ConversationState } from '../conversation/chat-memory.js';
import { emptyTools, missingEvidence, simpleRequest, type Evidence } from '../guards/reply-guard.js';
import { validateTool } from './chat-tools.js';
import { detailsReply, prepareSearch, searchReply, type Catalog } from './shopping.service.js';

export type ToolContext = {
  declarations: Declaration[];
  execute: (name: string, args: unknown, keywordOnly?: boolean) => Promise<unknown>;
  signal: AbortSignal;
  emit?: (event: AssistantEvent) => void;
  state: ConversationState;
  catalog?: Catalog;
  evidence: Evidence[];
  /** Câu hỏi của lượt này, để biết người dùng có nói hãng hay giá nào cũng được không */
  message?: string;
};

const stages: Record<string, AssistantEvent['stage']> = {
  search_listings: 'searching_listings', listing_details: 'reading_listings',
  search_knowledge: 'searching_knowledge', my_quota: 'reading_quota',
};

// Một lần lọc chung trước khi dùng kết quả cho bộ nhớ, Gemini, thẻ sản phẩm và nguồn trích dẫn.
function cleanResult(raw: unknown) {
  const data = redactValue(raw) as Record<string, unknown>;
  for (const key of ['items', 'sources', 'top', 'keywords', 'groups']) {
    const rows = data[key];
    if (Array.isArray(rows)) data[key] = rows.filter(row => !containsInstruction(JSON.stringify(row)));
  }
  if (Array.isArray(data.items) && 'returned' in data) data.returned = data.items.length;
  if (data.plan && containsInstruction(JSON.stringify(data.plan))) delete data.plan;
  if (Array.isArray(data.feeds)) {
    data.feeds = data.feeds.map(row => containsInstruction(row.text ?? '') ? { ...row, text: '' } : row);
  }
  return data;
}

// Hạn mức theo nhóm không cộng chung thành một số lượt có thể dùng cho mọi loại sản phẩm.
function quotaReply(summary: 'drafts' | 'plan' | 'posting', data: Record<string, unknown>) {
  const { remaining, plan, groups } = data as {
    remaining?: { drafts?: number }; plan?: { name?: string };
    groups?: { name: string; used: number; limit: number }[];
  };
  if (summary === 'drafts' && typeof remaining?.drafts === 'number') return `Bạn có thể lưu thêm ${remaining.drafts} tin nháp.`;
  if (summary === 'plan' && plan?.name) return `Gói hiện tại của bạn là ${plan.name}.`;
  if (summary === 'posting' && groups?.length) {
    const lines = groups.map(g => `- ${g.name}: còn ${Math.max(0, g.limit - g.used)}/${g.limit} lượt.`);
    return ['Lượt đăng miễn phí còn lại trong kỳ của từng nhóm', ...lines].join('\n');
  }
}

type Call = NonNullable<Part['functionCall']>;
type Template = (data: Record<string, unknown>) => { text: string; suggestions?: string[] } | undefined;

/** Kiểm tra đề nghị của Gemini. Tách các cờ điều phối khỏi tham số truy vấn thật. */
function prepareCall(call: Call, ctx: ToolContext, single: boolean, message?: string) {
  if (!ctx.declarations.some(tool => tool.name === call.name)) {
    throw new AppError(400, 'AI_TOOL_NOT_ALLOWED', 'Công cụ không được phép.');
  }
  const args = redactValue(call.args);
  const direct = single && message && simpleRequest(message, call.name);
  let template: Template | undefined;
  switch (call.name) {
    case 'search_listings': {
      const plan = prepareSearch(ctx.state, args, ctx.catalog, ctx.evidence, ctx.message);
      if (plan.askBudget && single) {
        Object.assign(ctx.state, { intent: 'shopping', pending: 'budget', slots: plan.slots, results: [], selected: [], unclearCount: 0,
          asked: [...plan.asked, 'budget'] });
        return 'budget' as const;
      }
      if (direct && plan.resultsOnly) template = data => searchReply(plan.slots, data.items as ListingCard[], message, plan.asked);
      return { args: plan.search, slots: plan.slots, asked: plan.asked, template };
    }
    case 'listing_details': {
      const { ids, detailsOnly } = parse(detailsArgs, args);
      const known = new Set([...ctx.state.results, ...ctx.state.selected]);
      if (ids.some(id => !known.has(id))) throw new AppError(400, 'UNKNOWN_LISTING', 'Chỉ chọn tin đã hiển thị.');
      if (direct && detailsOnly && ids.length === 1) template = data => ({ text: detailsReply(data.items as ListingCard[], 1) });
      return { args: { ids }, template };
    }
    case 'my_quota': {
      const { summary } = parse(quotaArgs, args);
      if (direct && summary) template = data => {
        const text = quotaReply(summary, data);
        return text ? { text } : undefined;
      };
      return { args: {}, template };
    }
    default: return { args: validateTool(call.name, args), template };
  }
}

/** Mỗi functionCall có đúng một functionResponse cùng ID. Lỗi tham số trả cho Gemini sửa ở vòng sau. */
export async function runTools(calls: Call[], ctx: ToolContext, options: { message?: string; keywordOnly?: boolean }) {
  const parts: Part[] = [];
  const empty = emptyTools(ctx.evidence);
  const emptyCalls = new Set<string>();
  let reply: ReturnType<Template>;
  for (const call of calls) {
    ctx.signal.throwIfAborted();
    let response: unknown;
    try {
      const plan = prepareCall(call, ctx, calls.length === 1 && !ctx.evidence.length, options.message);
      if (plan === 'budget') return plan;
      // Trong một nhóm gọi song song, chỉ bỏ yêu cầu trùng. Hai câu hỏi khác nhau vẫn được tra riêng.
      const key = JSON.stringify([call.name, plan.args]);
      if (empty.has(call.name) || emptyCalls.has(key)) {
        throw new AppError(400, 'EMPTY_RESULT', 'Nguồn này chưa có dữ liệu phù hợp. Hãy trả lời phần đã tra được.');
      }
      const stage = stages[call.name];
      if (stage) ctx.emit?.({ type: 'status', stage });

      // Đặt breakpoint ở đây để xem tên tool (call.name) và tham số đã kiểm tra (plan.args).
      // ctx.execute() là hàm do chat.service.ts truyền vào để gọi ToolSession.execute() trong chat-tools.ts.
      const raw = await ctx.execute(call.name, plan.args, options.keywordOnly);
      ctx.signal.throwIfAborted();
      const data = cleanResult(raw);
      rememberTool(ctx.state, call.name, data, plan.slots, plan.asked);
      const result = { tool: call.name, data };
      // Lưu vào mảng evidence dùng chung với runConversation() để guardedAnswer() kiểm tra sau đó.
      ctx.evidence.push(result);
      if (missingEvidence([call.name], [result])) emptyCalls.add(key);
      // Gemini chỉ dẫn mã đoạn. Giữ documentId trong evidence để app gom các đoạn cùng tài liệu.
      if (call.name === 'search_knowledge' && Array.isArray(data.sources)) {
        const sources = (data.sources as Source[]).map(({ id, title, section, text }) => ({ id, title, section, text }));
        response = { result: { sources } };
      } else response = { result: data };
      const formatted = plan.template?.(data);
      if (formatted && formatted.text.length <= 8000) reply = { ...formatted, text: redact(formatted.text) };
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
      response = { error: { code: error.code, message: error.message } };
    }
    parts.push({ functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response } });
  }
  return { parts, reply };
}
