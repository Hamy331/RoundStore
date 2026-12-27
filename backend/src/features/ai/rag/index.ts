// Sau khi Gemini chọn tool, chat-tools.ts gọi một trong các hàm tìm kiếm bên dưới.
export { retrieve } from './5-retrieval/knowledge/search-documents.js';
export { searchListings, keywordListings, type FoundListing } from './5-retrieval/listings/search-listings.js';

// Khi quản trị viên lập chỉ mục tài liệu hoặc xem trạng thái.
export { indexDocument } from './pipeline.js';
export { indexStatus } from './repositories/knowledge.repository.js';
