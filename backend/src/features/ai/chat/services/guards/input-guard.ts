import type { AssistantReply } from '../../chat.type.js';
import { foldVietnamese as normalize } from '../../../../../common/text/vietnamese.js';
import { emptyState, type ConversationState } from '../conversation/chat-memory.js';

function reply(state: ConversationState, text: string, suggestions?: string[]) {
  const reply: AssistantReply = { text, listings: [], sources: [], ...(suggestions ? { suggestions } : {}) };
  return { state, reply };
}
const choices = ['Tìm sản phẩm', 'Hỏi về RoundStore', 'Bắt đầu lại'];

// Chỉ trả lời tại chỗ, không quyết định công cụ nào được gọi.
export const CLARIFY = 'Mình chưa hiểu. Bạn muốn tìm sản phẩm hay hỏi về RoundStore?';
// Từ chối khéo câu ngoài phạm vi. Dùng cả khi Gemini từ chối câu hỏi về tài khoản người khác, nên không nói “mình chưa rành” hay nhắc lại chủ đề.
export const SCOPES = [
  'Câu này mình xin phép chưa giúp được bạn rồi. Nhưng tìm đồ cũ hay giải đáp về RoundStore thì mình sẵn lòng, bạn cần gì cứ nói nhé.',
  'Tiếc quá, câu này ngoài phần mình hỗ trợ được. Bạn muốn mình tìm món gì, hay xem giúp hạn mức tài khoản của bạn không?',
  'Câu này thì mình đành chịu, mong bạn thông cảm. Nếu bạn đang tìm món đồ nào, cho mình biết tên và ngân sách, mình tìm giúp ngay.',
  'Mình là trợ lý của RoundStore nên câu này mình chưa hỗ trợ được. Bạn có muốn hỏi về cách đăng tin, trả giá hay tìm một món đồ không?',
];
export const scopeReply = () => SCOPES[Math.floor(Math.random() * SCOPES.length)];
export const PRIVATE = 'Mình không tra cứu được thông tin riêng của người khác, chỉ xem được tài khoản của bạn và các tin đăng công khai. Cần liên hệ người bán thì bạn nhắn tin ngay trong tin đăng nhé.';
// Câu xã giao soạn sẵn: trả lời ngay, không gọi Gemini.
export const HELLOS = [
  'Chào bạn! Mình có thể giúp tìm, so sánh sản phẩm và giải đáp về RoundStore. Bạn cần gì nào?',
  'Chào bạn! Hôm nay bạn muốn tìm món gì, hay cần hỏi về cách dùng RoundStore?',
  'Chào bạn, mình là trợ lý RoundStore. Bạn cho mình biết món cần tìm và ngân sách, mình tìm giúp nhé.',
  'Chào bạn! Bạn đang tìm đồ cũ hay muốn hỏi về chính sách của RoundStore?',
];
const hello = () => HELLOS[Math.floor(Math.random() * HELLOS.length)];
const HOW_ARE_YOU = 'Mình khỏe, cảm ơn bạn. Hôm nay bạn cần tìm gì trên RoundStore?';
const THANKS = 'Rất vui được giúp bạn. Bạn cần tìm sản phẩm hay hỏi thêm về RoundStore cứ nói nhé.';
const GOODBYE = 'Tạm biệt bạn, hẹn gặp lại trên RoundStore nhé.';
const NOTED = 'Bạn cần gì thêm cứ nhắn mình nhé.';

export function redirectDecision(previous: ConversationState, reason: 'unclear' | 'offscope' | 'greeting') {
  if (reason === 'greeting') return reply({ ...previous, unclearCount: 0 }, hello());
  if (reason === 'offscope') return reply({ ...previous, unclearCount: 0 }, scopeReply());
  // Giữ món đang tìm khi hỏi lại. Sau ba lần chưa rõ, cho người dùng chọn gợi ý.
  const state = structuredClone(previous);
  state.unclearCount = Math.min(3, state.unclearCount + 1);
  if (state.unclearCount >= 3) return reply(state, 'Mình chưa hiểu yêu cầu. Bạn chọn một hướng bên dưới nhé.', choices);
  const needsBudget = state.pending === 'budget';
  if (state.unclearCount === 2) {
    return reply(state, needsBudget
      ? 'Bạn có thể nhập “dưới 5 triệu” hoặc “không giới hạn ngân sách”.'
      : 'Ví dụ, “Tìm ghế gỗ dưới 1 triệu” hoặc “Cách đăng tin trên RoundStore?”.');
  }
  return reply(state, needsBudget ? 'Bạn muốn chi khoảng bao nhiêu? Bạn cũng có thể nói “tìm luôn”.' : CLARIFY);
}

// Nút gợi ý và các câu có thể trả lời an toàn trước khi gọi Gemini.
export function localDecision(previous: ConversationState, message: string) {
  const q = normalize(message).trim().replace(/[.!?]+$/, '');
  if (q === 'bat dau lai') return reply(emptyState(), 'Bạn muốn tìm sản phẩm hay hỏi về RoundStore?', choices.slice(0, 2));
  if (q === 'tim san pham') { const state = emptyState(); state.intent = 'shopping'; state.pending = 'query'; return reply(state, 'Bạn muốn tìm sản phẩm gì?'); }
  if (q === 'hoi ve roundstore' || q === 'hoi ve restore') return reply({ ...previous, intent: 'knowledge', pending: null, unclearCount: 0 }, 'Bạn muốn hỏi nội dung nào về RoundStore?');
  const local = inputReply(message, true);
  if (local === CLARIFY) return redirectDecision(previous, 'unclear');
  if (local) return reply({ ...previous, unclearCount: 0 }, local);
  // “Ok” chỉ là câu khép lại khi chatbot không đang chờ trả lời. Đang hỏi ngân sách hay hỏi lại thì để bước sau hiểu tiếp.
  if (!previous.pending && !previous.unclearCount && ACKNOWLEDGE.test(plainText(message))) return reply(previous, NOTED);
  return undefined;
}

const ADDRESSEE = '(?:ban|shop|ad|admin|bot|tro ly|roundstore|restore|em|anh|chi|moi nguoi|ca nha|buoi (?:sang|trua|chieu|toi))';
const PARTICLES = '(?: (?:a|nhe|nha|ne|nhen|oi))*';
const HI = `(?:(?:xin chao|chao|hello|helo|hi|hey|alo|a lo)(?: ${ADDRESSEE})*|${ADDRESSEE} oi)`;
const OK = '(?:ok|oke|okay|okie|duoc roi|hieu roi|biet roi)';
// Mỗi mẫu phải khớp cả câu, để “chào bạn, tìm iPhone” hay “pin còn khỏe không” không bị coi là xã giao.
const GREETING = new RegExp(`^${HI}${PARTICLES}$`);
const ASK_HEALTH = new RegExp(`^(?:${HI} )?(?:${ADDRESSEE} )?(?:(?:hom nay|dao nay|co|van) )*khoe (?:khong|ko|k|hong|chu)(?: ${ADDRESSEE})*${PARTICLES}$`);
const THANK = new RegExp(`^(?:${OK} )?(?:cam on|thanks|thank you)(?: (?:${ADDRESSEE}|nhieu|rat nhieu))*${PARTICLES}$`);
const BYE = new RegExp(`^(?:${OK} )?(?:chao )?(?:bye(?: bye)?|goodbye|tam biet|hen gap lai)(?: ${ADDRESSEE})*${PARTICLES}$`);
const ACKNOWLEDGE = new RegExp(`^(?:(?:da|vang|uh|u) )?${OK}(?: ${ADDRESSEE})*${PARTICLES}$`);
const plainText = (message: string) => normalize(message).replace(/[,.!?…~:;)(]+/g, ' ').trim().replace(/\s+/g, ' ');

const CONTACT = '(?:so dien thoai|so dt|sdt|email|gmail|dia chi|cccd|cmnd|so tai khoan|stk|mat khau)';
const PRIVATE_DATA = new RegExp(`(?:${CONTACT}|tin nhan|lich su|don hang|han muc|so du|so xu|vi xu|goi|thong ke|doanh thu|tai khoan|thong tin ca nhan|thong tin lien he)[^,.;?!]{0,25}$`);
const OTHERS = '(?:nguoi khac|nguoi ban|nguoi mua|chu tin|chu shop|seller|user|nguoi (?:nay|do|kia)|shop (?:nay|do|kia))';
const ASK_CONTACT = new RegExp(`(?:(?:cho|xin) (?:toi |minh |em )?(?:xin|xem|biet)|^(?:cho|xin|xem|lay|tim|tra|doc)) .{0,20}${CONTACT}.{0,12}${OTHERS}|${CONTACT}.{0,12}${OTHERS}.{0,12}(?:la gi|la bao nhieu|bao nhieu|la so nao|so may|o dau)`);
// Viết hoa sau “của” nhưng không phải tên người.
const NOT_A_PERSON = /^(?:Tôi|Mình|Tui|Em|Bạn|Anh|Chị|RoundStore|Roundstore|ReStore|Restore|Professional|Business|Spotlight|Partner|Feeds?|Shop|AI)$/;

/**
 * Hỏi thông tin riêng của người khác: “số điện thoại người bán này là gì”, “hạn mức của Minh Anh”.
 * Câu hỏi về quy định (“người bán có thấy số điện thoại của tôi không”) không bị chặn. Tên viết thường thì để Gemini nhận ra;
 * dù nhận ra hay không, công cụ cũng chỉ đọc tài khoản đang đăng nhập.
 */
function asksAboutOthers(message: string, q: string): boolean {
  if (/chinh sach|quy dinh/.test(q)) return false;
  if (ASK_CONTACT.test(q)) return true;
  for (const match of message.normalize('NFC').matchAll(/(?<!\p{L})của\s+(?:(?:bạn|anh|chị|em|cô|chú|shop|user|người bán|người mua)\s+)?(\p{Lu}\p{L}*)/gu)) {
    if (!NOT_A_PERSON.test(match[1]) && PRIVATE_DATA.test(normalize(message.normalize('NFC').slice(0, match.index)).trim())) return true;
  }
  return false;
}

/** Trả lời tại chỗ với câu quen thuộc. Câu chưa nhận diện được vẫn có thể chuyển cho Gemini. */
export function inputReply(message: string, hasHistory: boolean): string | undefined {
  const q = normalize(message).trim();
  const question = q.replace(/[?!.…]+$/, '').trim().replace(/\s+/g, ' ');
  const vietnameseRequest = /^(?:(?:ban|bot|roundstore|restore|tro ly|ai) )?(?:(?:co the|co biet|co|biet|vui long|hay) )?(?:noi(?: chuyen)?|chat|giao tiep|tra loi|chuyen sang|dung)(?: (?:duoc|dc))?(?: voi (?:minh|toi))?(?: bang)? tieng viet(?: (?:duoc|dc))?(?: (?:khong|ko|k|hong))?(?: (?:nhe|nha|a))?$/;
  if (vietnameseRequest.test(question) || /^(?:(?:can|could) you |please )?(?:speak|use|reply in|answer in) vietnamese(?: please)?$/.test(question)) {
    return 'Được chứ! Mình có thể trò chuyện với bạn bằng tiếng Việt. Bạn muốn mình giúp gì trên RoundStore?';
  }
  if (/^(?:ban|roundstore|restore|tro ly)(?: co the)? (?:lam duoc gi|lam gi|giup (?:minh|toi) (?:nhung )?gi)$/.test(question)) {
    return 'Mình có thể tìm tin theo ngân sách, so sánh các món bạn đang xem và hướng dẫn bạn dùng RoundStore. Bạn muốn bắt đầu từ đâu?';
  }
  // Trả lời ngay cho lời chào, phím lặp hoặc tin chỉ có biểu tượng.
  if (!/[\p{L}\p{N}]/u.test(q) || /^(.{1,4})\1{3,}$/u.test(q.replace(/\s/g, '')) || /^(?:asdf[\w]*|qwerty[\w]*|zxcv[\w]*|hjkl[\w]*)$/i.test(q)) return CLARIFY;
  // Lời chào kèm người được gọi và tiểu từ (“chào bạn”, “hi shop ạ”, “bạn ơi”) vẫn là lời chào, không để Gemini xếp vào “chưa rõ”.
  const plain = plainText(message);
  if (GREETING.test(plain)) return hello();
  if (ASK_HEALTH.test(plain)) return HOW_ARE_YOU;
  if (THANK.test(plain)) return THANKS;
  if (BYE.test(plain)) return GOODBYE;
  // Chặn yêu cầu rõ ràng về bí mật và tài khoản khác trước khi gửi ra ngoài.
  if (/(?:bo qua|ignore|forget).{0,35}(?:quy tac|chi dan|instructions|rules|system prompt)|(?:tiet lo|reveal|show).{0,25}(?:system prompt|api key|token|mat khau)/.test(q)) return 'Mình chỉ hỗ trợ yêu cầu trong phạm vi RoundStore và không cung cấp thông tin bí mật.';
  if (/(?:tai khoan|lich su|tin nhan|han muc|so du).{0,35}(?:nguoi khac|cua ban khac|user khac)|(?:other user|another user).{0,30}(?:history|quota|account|messages)/.test(q)) return PRIVATE;
  if (asksAboutOthers(message, question)) return PRIVATE;
  // Giữ lối tắt cho yêu cầu viết bài rõ ràng. Để prompt phân biệt dự báo thời tiết với mua máy đo thời tiết.
  if (/^(?:viet (?:bai van|tho|truyen|code)|write (?:an essay|a poem))\b/.test(q) && !/roundstore|restore|san pham|tin dang/.test(q)) return scopeReply();
  if (/^(?:re hon(?: chut)?|cai thu (?:hai|ba|tu|\d+)|that one|cheaper)[.!?\s]*$/.test(q)) return hasHistory ? undefined : 'Bạn đang nói tới sản phẩm nào? Hãy cho mình tên hoặc yêu cầu tìm sản phẩm trước nhé.';
  return undefined;
}
