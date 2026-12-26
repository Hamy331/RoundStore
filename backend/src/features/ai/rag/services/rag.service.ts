// Sau khi Gemini chọn tool, chat-tools.ts gọi một trong các hàm tìm kiếm bên dưới.
export { retrieve } from './knowledge/retrieval.service.js';
export { searchListings, keywordListings, type FoundListing } from './listings/listing-search.service.js';

// Khi quản trị viên lập chỉ mục tài liệu hoặc xem trạng thái.
export { indexDocument } from './knowledge/indexing.service.js';
export { indexStatus } from '../repositories/rag.repository.js';
