-- 1. PostgreSQL giữ công việc ngay cả khi backend đang tắt. NOTIFY chỉ đánh thức
-- listing-ai-index.job.ts sau khi giao dịch thành công, không gửi nội dung tin.
CREATE TABLE "AiListingIndexTask" (
  "listingId" TEXT PRIMARY KEY REFERENCES "Listing"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "runAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,
  failures INTEGER NOT NULL DEFAULT 0,
  "leaseId" UUID
);
CREATE INDEX "AiListingIndexTask_runAt_idx" ON "AiListingIndexTask" ("runAt");

-- 2. Duyệt, đến giờ đăng, mở bán lại và sửa tin đều đi qua đây.
-- Giữ cơ chế xóa index cũ: trigger AiListingIndex_queue_deletion sẽ lưu point cần dọn.
CREATE OR REPLACE FUNCTION invalidate_ai_listing_index() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.title, OLD.description, OLD.price, OLD."categoryId", OLD.condition, OLD.status, OLD.attributes, OLD."ownerId")
       IS NOT DISTINCT FROM
       ROW(NEW.title, NEW.description, NEW.price, NEW."categoryId", NEW.condition, NEW.status, NEW.attributes, NEW."ownerId") THEN
      RETURN NEW;
    END IF;
    DELETE FROM "AiListingIndex" WHERE "listingId" = NEW.id;
  END IF;

  IF NEW.status = 'AVAILABLE' THEN
    INSERT INTO "AiListingIndexTask" ("listingId") VALUES (NEW.id)
    ON CONFLICT ("listingId") DO UPDATE SET "runAt" = now(), failures = 0, "leaseId" = NULL;
    PERFORM pg_notify('listing_index', '');
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'AVAILABLE' THEN
    DELETE FROM "AiListingIndexTask" WHERE "listingId" = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Listing_enqueue_new_index" AFTER INSERT ON "Listing"
FOR EACH ROW WHEN (NEW.status = 'AVAILABLE') EXECUTE FUNCTION invalidate_ai_listing_index();

-- 3. Khóa/mở tài khoản cũng thay đổi khả năng tìm thấy tin dù Listing không đổi.
CREATE FUNCTION refresh_owner_listing_index() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'ACTIVE' THEN
    INSERT INTO "AiListingIndexTask" ("listingId")
      SELECT id FROM "Listing" WHERE "ownerId" = NEW.id AND status = 'AVAILABLE'
    ON CONFLICT ("listingId") DO UPDATE SET "runAt" = now(), failures = 0, "leaseId" = NULL;
    IF FOUND THEN PERFORM pg_notify('listing_index', ''); END IF;
  ELSE
    DELETE FROM "AiListingIndex" i USING "Listing" l
      WHERE i."listingId" = l.id AND l."ownerId" = NEW.id;
    DELETE FROM "AiListingIndexTask" t USING "Listing" l
      WHERE t."listingId" = l.id AND l."ownerId" = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "User_refresh_listing_index" AFTER UPDATE OF status ON "User"
FOR EACH ROW WHEN ((OLD.status = 'ACTIVE') <> (NEW.status = 'ACTIVE'))
EXECUTE FUNCTION refresh_owner_listing_index();

-- 4. Tin bị ẩn, hết hạn hoặc bị xóa cũng phải đánh thức worker để dọn Qdrant.
CREATE FUNCTION notify_listing_index_removal() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('listing_index', '');
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "AiListingIndex_notify_removal" AFTER DELETE ON "AiListingIndex"
FOR EACH ROW EXECUTE FUNCTION notify_listing_index_removal();
