// Dùng Gemini và Qdrant thật. Chỉ đọc danh mục và tin công khai, không lưu hội thoại.
import 'dotenv/config';
import { prisma } from '../src/lib/prisma.js';
import { configuredProvider } from '../src/features/ai/shared/gemini.provider.js';
import { emptyState } from '../src/features/ai/chat/services/conversation/chat-memory.js';
import { runConversation } from '../src/features/ai/chat/services/conversation/chat-conversation.js';
import { declarations } from '../src/features/ai/chat/services/tools/chat-tools.js';
import { searchArgs } from '../src/features/ai/chat/chat.validator.js';
import { AppError } from '../src/common/errors/app-error.js';
import { redact } from '../src/common/security/redaction.js';
import { activeCategories } from '../src/features/ai/rag/repositories/category.repository.js';
import { listingVectorStore } from '../src/features/ai/rag/repositories/listing-vector.repository.js';
import { searchListings } from '../src/features/ai/rag/services/listings/listing-search.service.js';

async function trace() {
  const message = process.argv.slice(2).join(' ') || 'Tìm laptop cho sinh viên dưới 10 triệu ở Hà Nội';
  const signal = new AbortController().signal;
  const provider = configuredProvider();
  const categories = await activeCategories();
  console.log('1. Câu hỏi', redact(message));
  const generate = provider.generate.bind(provider);
  provider.generate = async (...args) => {
    const answer = await generate(...args);
    const calls = answer.parts.flatMap(p => p.functionCall ? [p.functionCall.name] : []);
    console.log('2. Gemini', args[3], calls.length ? calls : 'trả lời');
    return answer;
  };
  const store = listingVectorStore();
  const search = store.search.bind(store);
  store.search = async (...args) => {
    const [vector, , offset] = args;
    if (!offset) console.log('4. Vector', vector.length, 'chiều, 5 giá trị đầu', vector.slice(0, 5));
    const hits = await search(...args);
    console.log('5. Qdrant', hits.length, 'ứng viên, điểm RRF đầu trang', hits.slice(0, 5).map(hit => hit.score));
    return hits;
  };
  const result = await runConversation({
    provider, message, previous: emptyState(), signal, declarations, catalog: categories,
    execute: async (name, args) => {
      // Script không có tài khoản. Chỉ thực thi tìm kiếm công khai.
      if (name !== 'search_listings') throw new AppError(400, 'TRACE_SEARCH_ONLY', 'Chỉ hỗ trợ tìm tin.');
      const input = searchArgs.parse(args);
      console.log('3. Điều kiện tìm', JSON.stringify(input));
      const listings = await searchListings(input, provider, signal, store);
      console.log('6. Sau khi kiểm tra PostgreSQL', listings.length, 'tin');
      return { items: listings.map(({ id, title, price, areaLabel }) => ({ id, title, price, areaLabel })) };
    },
  });
  console.log('7. Kết quả', result.text);
}

try {
  await trace();
} catch (error) {
  console.error('Trace dừng', error instanceof Error && 'code' in error ? error.code : 'Kiểm tra cấu hình và kết nối');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
