import type { ListingCondition } from '@prisma/client';

export type ListingInspection = {
  title: string; description: string; condition: ListingCondition | null; prohibited: boolean;
  /** Ảnh không khớp nội dung tin hoặc có nhiều món bán riêng. */
  mismatch: boolean; reason: string;
  /** Thiếu kết quả từng ảnh hoặc có ảnh chưa xác định được sản phẩm. */
  incomplete?: boolean;
  /** Gemini chặn vì nội dung nhạy cảm nên chưa thật sự xem; prohibited lúc này chỉ là nghi */
  blocked?: boolean;
};
