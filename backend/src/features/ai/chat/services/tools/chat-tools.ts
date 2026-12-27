/**
 * Theo một lượt hỏi từ chat.service.ts → runConversation() → runTools() → ToolSession.execute().
 * Gemini chỉ đưa tên và tham số. Backend lấy userId từ phiên đăng nhập và chọn hàm bên dưới.
 */
import { z } from 'zod';
import { AppError } from '../../../../../common/errors/app-error.js';
import { parse } from '../../../../../common/validation/schemas.js';
import { keywordListings, retrieve, searchListings, type FoundListing } from '../../../rag/index.js';
import { isProviderRateLimit } from '../response/rate-limit-fallback.js';
import { findVisible } from '../../../../listings/repositories/listing.repository.js';
import { toListingDto } from '../../../../listings/listing.dto.js';
import { getMyStore } from '../../../../commerce/services/store.service.js';
import { detailsArgs, knowledgeArgs, noArgs, quotaArgs, searchArgs, searchToolArgs } from '../../chat.validator.js';
import type { AiProvider, Declaration } from '../../../shared/ai.type.js';
import { getInsights } from '../../../../listings/services/insights.service.js';
import { postingQuota } from '../../../../listings/services/posting-quota.service.js';
import { prisma } from '../../../../../lib/prisma.js';
import { assertProfessional, professionalOf } from '../../../../commerce/services/professional.service.js';
import { categoryMetadata } from '../../../rag/repositories/category.repository.js';
import { attributeLines, toCard } from '../../../rag/5-retrieval/listings/listing-card.js';

// 1. Thêm tool tại đây. Schema ở chat.validator.ts dùng chung cho Gemini và bước kiểm tra đầu vào.
const definitions = [
  {
    name: 'search_listings',
    description: 'Tìm tin đang bán theo tên, hãng, danh mục, ngân sách VND, khu vực, tình trạng và nhu cầu. Dùng refine để lọc tiếp, clear để bỏ điều kiện.',
    schema: searchToolArgs,
  },
  {
    name: 'listing_details',
    description: 'Đọc thông tin hiện tại của tối đa ba tin công khai đã hiển thị để xem chi tiết hoặc so sánh.',
    schema: detailsArgs,
  },
  {
    name: 'my_quota',
    description: 'Đọc gói, số nháp và hạn mức đăng tin của tài khoản đang đăng nhập.',
    schema: quotaArgs,
  },
  {
    name: 'my_seller_insights',
    description: 'Đọc thống kê của người bán Professional trong 7 ngày trọn vẹn gần nhất và 7 ngày trước đó theo giờ Việt Nam. Có lượt mở, tin nổi bật, người tìm kiếm và tiếp cận Feeds.',
    schema: noArgs,
  },
  {
    name: 'search_knowledge',
    description: 'Tra cứu tài liệu đã duyệt của RoundStore. Không suy đoán chính sách khi thiếu nguồn.',
    schema: knowledgeArgs,
  },
] as const;

// Chỉ chuyển Zod sang JSON Schema một lần khi nạp module. GeminiProvider gửi danh sách này ở mỗi vòng.
export const declarations: Declaration[] = definitions.map(({ name, description, schema }) => {
  const { $schema: _, ...parametersJsonSchema } = z.toJSONSchema(schema);
  return { name, description, parametersJsonSchema };
});

export function validateTool(name: string, args: unknown) {
  const tool = definitions.find(item => item.name === name);
  if (!tool) throw new AppError(400, 'AI_TOOL_NOT_ALLOWED', 'Công cụ không được phép.');
  return parse(tool.schema, args);
}

// 2. Mỗi lượt có một phiên riêng. Switch chỉ điều hướng, từng hàm bên dưới đọc dữ liệu của mình.
export class ToolSession {
  constructor(readonly userId: string, readonly provider: AiProvider, readonly signal: AbortSignal) {}

  async execute(name: string, args: unknown, keywordOnly = false) {
    this.signal.throwIfAborted();
    // Backend đối chiếu tên tool với các case được phép rồi gọi hàm tương ứng.
    // Ví dụ 'search_knowledge' → searchKnowledgeTool() → retrieve() → trả dữ liệu về runTools().
    switch (name) {
      case 'search_listings': return searchListingsTool(parse(searchArgs, args), this, keywordOnly);
      case 'listing_details': return listingDetailsTool(parse(detailsArgs, args).ids, this.signal);
      case 'search_knowledge': return searchKnowledgeTool(parse(knowledgeArgs, args).query, this);
      case 'my_quota':
        parse(noArgs, args);
        return getMyQuota(this.userId);
      case 'my_seller_insights':
        parse(noArgs, args);
        return getSellerInsights(this.userId);
      default: throw new AppError(400, 'AI_TOOL_NOT_ALLOWED', 'Công cụ không được phép.');
    }
  }
}

// 3a. Tìm tin bằng RAG. Nếu Gemini hết hạn mức khi tạo vector, vẫn có thể tra từ khóa bằng SQL.
async function searchListingsTool(input: z.infer<typeof searchArgs>, session: ToolSession, keywordOnly: boolean) {
  let found: FoundListing[];
  let mode = keywordOnly ? 'keyword' : 'hybrid';
  try {
    found = keywordOnly ? await keywordListings(input) : await searchListings(input, session.provider, session.signal);
  } catch (error) {
    if (keywordOnly || !isProviderRateLimit(error)) throw error;
    found = await keywordListings(input);
    mode = 'keyword';
  }
  const metadata = await categoryMetadata(found.map(item => item.categoryId));
  const items = found.map(item => toCard(item, metadata.get(item.categoryId ?? '')));
  return { items, returned: items.length, mode };
}

// 3b. ID đã được đối chiếu với bộ nhớ. Đọc lại tin để tránh dùng giá cũ hoặc hiển thị tin vừa ẩn.
async function listingDetailsTool(ids: string[], signal: AbortSignal) {
  const items = [];
  for (const id of ids) {
    signal.throwIfAborted();
    const listing = await findVisible(id);
    if (!listing) continue;
    const dto = toListingDto(listing);
    const metadata = (await categoryMetadata([dto.categoryId])).get(dto.categoryId ?? '');
    items.push({
      ...toCard(dto, metadata), description: dto.description, attributes: dto.attributes,
      specs: attributeLines(dto.attributes, metadata, dto.subcategoryId).map(line => line.text),
    });
  }
  return { items };
}

// 3c. Giữ ID đoạn tài liệu để citeSources() ghép đúng nguồn vào câu trả lời.
async function searchKnowledgeTool(query: string, session: ToolSession) {
  return { sources: await retrieve(query, session.provider, session.signal) };
}

// 3d. Hạn mức đăng tính theo kỳ của từng nhóm. Lượt nháp lấy từ gói hiện tại.
async function getMyQuota(userId: string) {
  const now = new Date();
  const [{ package: plan, usage, remaining, endsAt }, quota, professional] = await Promise.all([
    getMyStore(userId), postingQuota(prisma, userId, now), professionalOf(prisma, userId, now),
  ]);
  return {
    plan: { name: plan.name, tier: plan.tier },
    usage: { drafts: usage.drafts, today: usage.today, promotionsThisMonth: usage.promotionsThisMonth },
    remaining: { drafts: remaining.drafts, listingsToday: remaining.listingsToday, promotionsThisMonth: remaining.promotionsThisMonth },
    endsAt: endsAt?.toISOString() ?? null,
    groups: quota.groups.map(group => ({ ...group, cycleStartsAt: group.cycleStartsAt.toISOString(), cycleEndsAt: group.cycleEndsAt.toISOString() })),
    professional: { ...professional, endsAt: professional.endsAt?.toISOString() ?? null, paidUntil: professional.paidUntil?.toISOString() ?? null },
    creditsSupported: false,
  };
}

// 3e. Kiểm tra quyền trước khi đọc thống kê. Bỏ danh sách lượt xem chi tiết khỏi dữ liệu gửi Gemini.
async function getSellerInsights(userId: string) {
  await assertProfessional(prisma, userId, new Date(), 'Trợ lý thống kê');
  const { listingViews: _, ...data } = await getInsights(userId);
  if (!data.professional) throw new AppError(403, 'PROFESSIONAL_REQUIRED', 'Gói người bán Professional đã hết hạn.');
  return data;
}
