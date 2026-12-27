import { AppError } from '../../../../common/errors/app-error.js';
import * as repository from '../repositories/knowledge.repository.js';

/** Đọc đúng phiên bản mà quản trị viên yêu cầu lập chỉ mục. */
export async function loadDocument(id: string) {
  const document = await repository.findDocument(id);
  if (!document) throw new AppError(404, 'KNOWLEDGE_NOT_READY', 'Tài liệu phải đang bật và đã được lập chỉ mục nội dung.');
  return { id: document.id, version: document.updatedAt, title: document.title, content: document.content };
}
