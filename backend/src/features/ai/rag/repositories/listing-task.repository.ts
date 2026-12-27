import { prisma } from '../../../../lib/prisma.js';
import { RAG_CONFIG } from '../rag.config.js';

export type IndexTask = { listingId: string; leaseId: string; failures: number };

// Nhiều server có thể nhận cùng thông báo. Chỉ một server giữ quyền xử lý mỗi tin.
// Nếu server dừng giữa chừng, runAt cho phép nhận lại việc sau khi hết hạn.
export async function claimNext(): Promise<IndexTask | undefined> {
  const [task] = await prisma.$queryRaw<IndexTask[]>`
    UPDATE "AiListingIndexTask"
    SET "leaseId" = gen_random_uuid(), "runAt" = now() + ${RAG_CONFIG.indexing.leaseMs} * interval '1 millisecond'
    WHERE "listingId" = (
      SELECT "listingId" FROM "AiListingIndexTask" WHERE "runAt" <= now()
      ORDER BY "runAt", "listingId" LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    RETURNING "listingId", "leaseId", failures`;
  return task;
}

// Một bản sửa mới sẽ thay leaseId. Kết quả của lần cũ không được xóa hoặc hoãn bản mới.
export function discardTask({ listingId, leaseId }: IndexTask) {
  return prisma.aiListingIndexTask.deleteMany({ where: { listingId, leaseId } });
}

export function retryTask({ listingId, leaseId, failures }: IndexTask) {
  const delay = RAG_CONFIG.indexing.retryDelaysMs[failures];
  // Dùng cùng đồng hồ PostgreSQL với claimNext(). Hết lượt thì giữ bản ghi với runAt = NULL.
  return prisma.$executeRaw`
    UPDATE "AiListingIndexTask"
    SET failures = failures + 1, "leaseId" = NULL,
        "runAt" = now() + ${delay ?? null}::int * interval '1 millisecond'
    WHERE "listingId" = ${listingId} AND "leaseId" = ${leaseId}::uuid`;
}

// Hàng đợi trống hoặc chỉ còn tin hết lượt thử thì worker ngủ đến khi có NOTIFY.
export async function nextDelayMs() {
  const [next] = await prisma.$queryRaw<{ delay: number }[]>`
    SELECT GREATEST(0, ceil(extract(epoch FROM ("runAt" - now())) * 1000))::int AS delay
    FROM "AiListingIndexTask" WHERE "runAt" IS NOT NULL ORDER BY "runAt" LIMIT 1`;
  return next?.delay ?? null;
}
