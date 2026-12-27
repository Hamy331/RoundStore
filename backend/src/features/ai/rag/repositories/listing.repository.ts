import { Prisma } from '@prisma/client';
import { prisma } from '../../../../lib/prisma.js';
import { AppError } from '../../../../common/errors/app-error.js';
import { withQuotaTransaction } from '../../../commerce/index.js';
import { listingSelect } from '../../../listings/listing.dto.js';
import { visible } from '../../../listings/repositories/listing.repository.js';
import { listingHash } from '../1-source-text/listing-source.js';
import { RAG_CONFIG } from '../rag.config.js';
import { provinceCodeOf } from '../5-retrieval/listings/listing-area.js';
import { conditionsFor, type ConditionFilter } from '../5-retrieval/listings/listing-condition.js';

export type ListingSearchInput = {
  q: string;
  minPrice?: string;
  maxPrice?: string;
  categoryId?: string;
  subcategoryId?: string;
  brand?: string;
  area?: string;
  condition?: ConditionFilter;
  context?: string;
};

// 1. Khi khởi động, worker bỏ chỉ mục của tin đã ẩn rồi bổ sung việc còn thiếu.
export const retireHidden = () => prisma.aiListingIndex.deleteMany({
  where: {
    OR: [
      { listing: { status: { not: 'AVAILABLE' } } },
      { listing: { owner: { status: { not: 'ACTIVE' } } } },
    ],
  },
});

// Chỉ thêm việc còn thiếu, giữ nguyên lịch retry của các tin đã nằm trong hàng đợi.
export const enqueueMissing = (model: string, collection: string) => prisma.$executeRaw`
  INSERT INTO "AiListingIndexTask" ("listingId")
  ${missingIndex(model, collection)}
  ON CONFLICT ("listingId") DO NOTHING`;

export const pendingListings = (model: string, collection: string, limit: number) =>
  prisma.$queryRaw<{ id: string }[]>`${missingIndex(model, collection)} ORDER BY l.id LIMIT ${limit}`;

// Dùng chung cho lúc khởi động và lệnh đồng bộ thủ công.
const missingIndex = (model: string, collection: string) => Prisma.sql`
  SELECT l.id FROM "Listing" l JOIN "User" u ON u.id=l."ownerId"
  LEFT JOIN "AiListingIndex" i ON i."listingId"=l.id
  WHERE l.status='AVAILABLE' AND u.status='ACTIVE'
    AND (i."listingId" IS NULL OR i.model <> ${model} OR i.collection <> ${collection})`;

// 2. indexListing() đọc tin trước khi tạo vector và kiểm tra lại khi ghi kết quả.
export const findPublicListing = (id: string) => prisma.listing.findFirst({
  where: { id, ...visible },
  select: listingSelect,
});

export async function publishIndex(listingId: string, pointId: string, sourceHash: string, model: string, collection: string, leaseId?: string) {
  await withQuotaTransaction(async (tx) => {
    const current = await tx.listing.findFirst({ where: { id: listingId, ...visible }, select: listingSelect });
    if (!current || listingHash(current) !== sourceHash) throw new AppError(409, 'LISTING_CHANGED', 'Tin đã thay đổi trong lúc lập chỉ mục.');
    const data = { pointId, sourceHash, model, collection, indexedAt: new Date() };
    await tx.aiListingIndex.upsert({ where: { listingId }, create: { listingId, ...data }, update: data });
    // Công bố index và hoàn tất việc trong cùng giao dịch. Lệnh index thủ công không cần leaseId.
    const done = await tx.aiListingIndexTask.deleteMany({ where: { listingId, leaseId } });
    if (leaseId && !done.count) throw new AppError(409, 'LISTING_CHANGED', 'Yêu cầu index đã được thay thế.');
  });
}

export async function queueUnpublishedPoint(pointId: string, collection: string) {
  // Có thể mất phản hồi sau commit. Chỉ xếp hàng xóa nếu điểm chưa được công bố.
  if (!await prisma.aiListingIndex.findUnique({ where: { pointId } })) {
    await prisma.aiVectorDeletion.upsert({ where: { pointId_collection: { pointId, collection } }, create: { pointId, collection }, update: {} });
  }
}

// 3. Khi chat, đổi ID điểm từ Qdrant thành tin còn công khai và thỏa bộ lọc hiện tại.
export const findCurrentCandidates = (pointIds: string[], model: string, collection: string, input: ListingSearchInput) =>
  prisma.aiListingIndex.findMany({
    where: { pointId: { in: pointIds }, model, collection, listing: filters(input) },
    include: { listing: { select: listingSelect } },
  });

// Nhánh tìm trực tiếp bằng SQL cũng dùng bộ lọc bên dưới.
export const browse = (input: ListingSearchInput) => prisma.listing.findMany({
  where: filters(input),
  select: listingSelect,
  orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
  take: RAG_CONFIG.search.candidates,
});

export const filters = (input: ListingSearchInput): Prisma.ListingWhereInput => {
  const provinceCode = provinceCodeOf(input.area);
  return {
    ...visible,
    price: {
      ...(input.minPrice ? { gte: new Prisma.Decimal(input.minPrice) } : {}),
      ...(input.maxPrice ? { lte: new Prisma.Decimal(input.maxPrice) } : {}),
    },
    ...(input.categoryId ? { categoryId: input.categoryId } : {}),
    ...(input.categoryId && input.subcategoryId ? { subcategoryId: input.subcategoryId } : {}),
    // Tỉnh/thành người dùng nói: chỉ lấy tin ở đó
    ...(provinceCode ? { location: { path: ['provinceCode'], equals: provinceCode } } : {}),
    // Tình trạng người dùng yêu cầu: tin khác mức hoặc không ghi tình trạng bị loại
    ...(input.condition ? { condition: { in: conditionsFor(input.condition) } } : {}),
  };
};
