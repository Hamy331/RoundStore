import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';

/**
 * Máy chủ đã bật AI chưa: AI_ENABLED=true và có GEMINI_API_KEY trong .env.
 * Đây là công tắc duy nhất của AI, chỉ đọc biến môi trường (không đọc database).
 */
export const aiConfigured = () => process.env.AI_ENABLED === 'true' && Boolean(process.env.GEMINI_API_KEY?.trim());

/** Ném 503 AI_NOT_CONFIGURED khi máy chủ chưa bật AI */
export function assertAiConfigured() {
  if (!aiConfigured()) throw new AppError(503, 'AI_NOT_CONFIGURED', 'Tính năng AI chưa được bật. Vui lòng thử lại sau.');
}

/** Middleware chặn route cần Gemini khi máy chủ chưa bật AI (đặt trước giới hạn lượt để không tính lượt) */
export const requireAiConfigured = (_req: Request, _res: Response, next: NextFunction) => {
  assertAiConfigured();
  next();
};
