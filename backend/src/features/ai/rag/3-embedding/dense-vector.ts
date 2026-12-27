import type { AiProvider } from '../../shared/ai.type.js';

/** Cả lúc index và lúc tìm kiếm đều dùng GeminiProvider.embed() với cùng model và số chiều. */
export function denseVector(provider: AiProvider, text: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return provider.embed(text, signal);
}
