import { Client } from 'pg';
import { aiConfigured } from '../../ai.config.js';
import { configuredProvider } from '../../shared/gemini.provider.js';
import type { AiProvider } from '../../shared/ai.type.js';
import type { VectorStore } from '../rag.type.js';
import { listingVectorStore } from '../4-vector-store/listing-vector.repository.js';
import { processIndexBatch, recoverListingIndex } from './listing-worker.js';

/** server.ts khởi động worker một lần. Job duyệt tin vẫn có lịch chạy riêng. */
export function startListingIndexWorker() {
  if (!aiConfigured()) return;
  try {
    return listenForListingIndex(configuredProvider(), listingVectorStore());
  } catch {
    console.warn('[ai:listings:index] Kiểm tra cấu hình Gemini và Qdrant.');
  }
}

// Luồng chính: trigger invalidate_ai_listing_index → NOTIFY → wake → processIndexBatch.
// LISTEN cần một kết nối PostgreSQL riêng, không đi qua pool theo transaction của Prisma.
export function listenForListingIndex(provider: AiProvider, store: VectorStore) {
  let client: Client;
  let stopped = false;
  let startup = true;
  let pending = false;
  let work: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let reconnect: NodeJS.Timeout | undefined;

  // 1. Đăng ký LISTEN ngay khi server khởi động. server.ts giữ hàm stop để đóng kết nối.
  void connect();
  return stop;

  async function connect() {
    const connection = new Client({
      connectionString: process.env.DIRECT_URL || process.env.DATABASE_URL,
      application_name: 'roundstore-listing-index', keepAlive: true, connectionTimeoutMillis: 10_000,
    });
    client = connection;
    connection.on('error', disconnected);
    connection.on('end', disconnected);
    // PostgreSQL phát NOTIFY sau commit. Dòng dưới đăng ký hàm nhận thông báo.
    connection.on('notification', wake);
    try {
      await connection.connect();
      await connection.query('LISTEN listing_index');
      wake(); // Đọc việc còn tồn sau khi đã LISTEN để không bỏ sót sự kiện trong lúc kết nối.
    } catch {
      disconnected();
    }

    function disconnected() {
      if (stopped || client !== connection || reconnect) return;
      console.warn('[ai:listings:index] Mất kết nối LISTEN, đang kết nối lại.');
      reconnect = setTimeout(() => {
        reconnect = undefined;
        void connect();
      }, 5_000);
      void connection.end().catch(() => {});
    }
  }

  // 2. Gộp thông báo đến trong lúc đang chạy, mỗi lần chỉ xử lý một đợt.
  function wake() {
    if (stopped) return;
    clearTimeout(retry);
    pending = true;
    if (work) return; // Có sự kiện giữa lúc xử lý thì chạy thêm một đợt ngay khi xong.
    work = drain().finally(() => {
      work = undefined;
      if (pending) wake();
    });
  }

  // 3. Lần đầu khôi phục việc còn thiếu. Sau đó chuyển sang listing-worker.ts.
  async function drain() {
    pending = false;
    let delay: number | null;
    try {
      if (startup) {
        await recoverListingIndex(provider, store);
        startup = false;
      }
      delay = await processIndexBatch(provider, store);
    } catch {
      // Lỗi hạ tầng khi đọc hàng đợi hoặc dọn vector. Lỗi từng tin được xử lý riêng.
      console.warn('[ai:listings:index] Chưa xử lý được hàng đợi, thử lại sau 30 giây.');
      delay = 30_000;
    }
    // Không có việc thì không đặt hẹn giờ. Chỉ hẹn khi còn việc hoặc cần retry.
    if (!stopped && delay !== null) retry = setTimeout(wake, delay);
  }

  async function stop() {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(reconnect);
    await client.end();
    await work;
  }
}
