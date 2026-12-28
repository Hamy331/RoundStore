-- Giữ thứ tự hiện tại và ảnh bìa, không xóa tệp ảnh trong kho lưu trữ.
BEGIN;

UPDATE "Listing" SET images = images[1:6] WHERE cardinality(images) > 6;
UPDATE "ListingRevision" SET images = images[1:6] WHERE cardinality(images) > 6;

ALTER TABLE "Listing" ADD CONSTRAINT "Listing_image_limit" CHECK (cardinality(images) <= 6);
ALTER TABLE "ListingRevision" ADD CONSTRAINT "ListingRevision_image_limit" CHECK (cardinality(images) <= 6);

COMMIT;
