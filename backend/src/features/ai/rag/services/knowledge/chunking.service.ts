import { RAG_CONFIG } from '../../rag.config.js';

const { maxChunkSize, maxChunks, overlap } = RAG_CONFIG.chunking;

/** Một mục của tài liệu. heading rỗng khi phần chữ đó không có đề mục. */
export type Section = { heading: string; body: string };

/** Đề mục là dòng ngắn đứng đầu một khối (sau dòng trống), không phải gạch đầu dòng hay câu trọn vẹn. */
function headingOf(line: string): string | undefined {
  // Tiêu đề quá dài sẽ được xử lý như văn bản để vẫn còn chỗ cho nội dung mới.
  if (line.length + 3 + overlap >= maxChunkSize) return undefined;
  const markdown = line.match(/^#{1,6}\s+(.+)$/)?.[1];
  if (markdown) return markdown.trim();
  return line.length <= 120 && !/^[-*•\d]/.test(line) && !/[.:;,!?}\]]$/.test(line) ? line : undefined;
}

function splitSections(title: string, content: string): Section[] {
  const sections: Section[] = [{ heading: '', body: '' }];
  let blockStart = true, firstLine = true;
  const lines = content.split(/\r?\n/).map(line => line.trimEnd());
  for (const [index, line] of lines.entries()) {
    if (!line) { blockStart = true; continue; }
    // Dòng đầu lặp lại tên tài liệu không phải là một mục. Admin có thể đặt tên ngắn hơn dòng này.
    const name = line.replace(/^#+\s+/, '');
    if (firstLine && (name.endsWith(title.trim()) || title.trim().endsWith(name))) { firstLine = false; continue; }
    firstLine = false;
    // Dòng ngắn đứng một mình là nội dung, không phải đề mục.
    const heading = line.startsWith('#') || (blockStart && lines[index + 1]) ? headingOf(line) : undefined;
    if (heading) sections.push({ heading, body: '' });
    else sections.at(-1)!.body += (sections.at(-1)!.body ? '\n' : '') + line;
    blockStart = false;
  }
  // Lời mở đầu ngắn (ngày cập nhật) đi cùng mục đầu tiên, không thành một đoạn gần như trống.
  const [intro, first] = sections;
  if (first && intro.body.length <= 200) {
    first.body = [intro.body, first.body].filter(Boolean).join('\n');
    sections.shift();
  }
  // Đề mục không có nội dung riêng (mục cha) được ghép vào mục sau, không bỏ chữ nào.
  return sections.flatMap((section, index) => {
    if (section.body || !section.heading) return section.body ? [section] : [];
    const next = sections[index + 1];
    if (!next) return [{ heading: '', body: section.heading }];
    next.body = [section.heading, next.body].filter(Boolean).join('\n');
    return [];
  });
}

/** Ưu tiên cuối dòng, cuối câu rồi khoảng trắng. Đoạn sau lùi lại overlap ký tự. */
function splitBody(body: string, limit: number): string[] {
  const parts: string[] = [];
  const text = body.trim();
  let start = 0;
  while (start + limit < text.length) {
    const head = text.slice(start, start + limit + 1);
    // Điểm cắt phải vượt phần lặp để mỗi vòng đều đọc thêm nội dung.
    const cut = [head.lastIndexOf('\n'), head.lastIndexOf('. ') + 1, head.lastIndexOf(' ')]
      .find(at => at >= limit / 3 && at > overlap) ?? limit;
    let end = start + cut;
    // Tránh cắt đôi ký tự Unicode có hai đơn vị UTF-16, ví dụ emoji.
    if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
    parts.push(text.slice(start, end));
    start = Math.max(start + 1, end - overlap);
    if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

/** Tính tiêu đề vào giới hạn độ dài, nhưng chỉ lặp phần thân trong cùng một mục. */
export function chunkText(title: string, content: string): string[] {
  const sections = splitSections(title, content).map(({ heading, body }) => {
    const prefix = heading ? `# ${heading}\n` : '';
    return splitBody(body, maxChunkSize - prefix.length).map(part => prefix + part);
  });
  const chunks = sections.flat();
  if (chunks.length <= maxChunks) return chunks;

  // Khi có quá nhiều mục nhỏ, ghép các mục ngắn liền kề. Giữ nguyên các mục dài đã chia.
  const packed: string[] = [];
  let group = '';
  for (const parts of sections) {
    if (parts.length === 1) {
      const item = parts[0].replace(/^# /, '');
      if (group && group.length + 2 + item.length <= maxChunkSize) {
        group += '\n\n' + item;
        continue;
      }
      if (group) packed.push(group);
      group = item;
    } else {
      if (group) packed.push(group);
      group = '';
      packed.push(...parts);
    }
  }
  if (group) packed.push(group);
  return packed;
}

/** Đọc lại đề mục và nội dung từ một đoạn đã lưu. Đoạn lập chỉ mục trước đây không có đề mục. */
export function readChunk(text: string): Section {
  const match = text.match(/^# (.+)\n([\s\S]*)$/);
  return match ? { heading: match[1], body: match[2] } : { heading: '', body: text };
}
