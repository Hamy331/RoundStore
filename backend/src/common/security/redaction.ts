const SECRET_NAMES = [
  'GEMINI_API_KEY', 'GEMINI_API_KEY_BACKUP', 'JWT_SECRET', 'JWT_REFRESH_SECRET',
  'DATABASE_URL', 'DIRECT_URL', 'VNPAY_HASH_SECRET', 'CLOUDINARY_URL',
];
const PRIVATE_FIELD = /^(password|secret|token|api[_-]?key|api[_-]?secret|access[_-]?token|refresh[_-]?token|authorization|otp|cccd|cmnd)$/i;

// \b không hiểu chữ có dấu: “là” đứng cạnh khoảng trắng vẫn không khớp \blà\b. Vì vậy tự xét ranh giới chữ.
const START = '(?<![\\p{L}\\p{N}_])', END = '(?![\\p{L}\\p{N}_])';
/** “mã OTP là 123456”, “OTP 123456”, “stk Vietcombank 0011 2233 44”: tối đa 4 từ rồi tới dãy từ 4 chữ số */
const PRIVATE_NUMBER = new RegExp(`(${START}(?:otp|cccd|cmnd|stk|số tài khoản|so tai khoan)(?:\\s+\\p{L}+){0,4}\\s*[:=]?\\s*)\\d(?:[ .-]?\\d){3,}`, 'giu');
/** “mật khẩu của tôi là abc”. Câu hỏi như “mật khẩu là gì” được giữ nguyên */
const SPOKEN_SECRET = new RegExp(`(${START}(?:password|mật khẩu|mat khau|api[_ -]?key|api[_ -]?secret|khóa api|khoa api|access[_ -]?token|refresh[_ -]?token|token)`
  + `(?:\\s+(?:của|cua)\\s+(?:tôi|toi|mình|minh|tui|em|anh|chị|chi))?\\s+(?:is|là|la)\\s+["']?)`
  + `(?!(?:gì|gi|sao|nào|nao|bao|một|mot|thế|the|không|khong|bí mật|bi mat|thông tin|thong tin|dữ liệu|du lieu)${END})[^\\s"',;]+`, 'giu');

// Đọc một lần cho cả đối tượng, kể cả khi có nhiều thẻ tin và đoạn lịch sử.
function configuredSecrets() {
  const secrets = SECRET_NAMES.map(name => process.env[name]);
  secrets.push(process.env.CLOUDINARY_URL?.match(/^cloudinary:\/\/[^:]+:([^@]+)@/)?.[1]);
  return secrets.filter((s): s is string => !!s && s.length >= 8);
}

function maskText(text: string, secrets: string[]) {
  let safe = text.normalize('NFC');
  for (const secret of secrets) safe = safe.replaceAll(secret, '[REDACTED]');
  return safe
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/\b(?:AIza[\w-]{20,}|sb_(?:secret|publishable)_[\w-]+|sk-[\w-]{16,})\b/g, '[REDACTED]')
    .replace(/((?:password|mat khau|mật khẩu|otp|api[_ -]?key|api[_ -]?secret|khóa api|khoa api|access[_ -]?token|refresh[_ -]?token|token|cccd|cmnd|so tai khoan|số tài khoản)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(PRIVATE_NUMBER, '$1[REDACTED]')
    .replace(SPOKEN_SECRET, '$1[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/(?<![\p{L}\p{N}_-])(?:\+84|0)[ .-]?[35789](?:[ .-]?\d){8}(?![\p{L}\p{N}_-])/gu, '[PHONE]');
}

export function redact(text: string): string {
  return maskText(text, configuredSecrets());
}

export function redactValue<T>(value: T): T {
  const secrets = configuredSecrets();
  function visit(item: unknown): unknown {
    if (typeof item === 'string') return maskText(item, secrets);
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([key, field]) =>
      [key, PRIVATE_FIELD.test(key) ? '[REDACTED]' : visit(field)]));
  }
  return visit(value) as T;
}
