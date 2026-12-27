import { createHash } from 'node:crypto';
import type { ListingRecord } from '../../../listings/listing.dto.js';

type SearchableListing = Pick<ListingRecord, 'title' | 'description' | 'price' | 'categoryId' | 'condition' | 'attributes'>;

export function listingText(listing: SearchableListing) {
  // Chỉ dùng trường công khai. Thứ tự các trường phải ổn định để mã băm không đổi.
  return JSON.stringify({
    title: listing.title,
    description: listing.description,
    price: listing.price.toString(),
    categoryId: listing.categoryId,
    condition: listing.condition,
    attributes: listing.attributes,
  });
}

// Tính lại khi tìm kiếm để loại tin đã sửa nhưng chưa có vector mới.
export const listingHash = (listing: SearchableListing) => createHash('sha256').update(listingText(listing)).digest('hex');
