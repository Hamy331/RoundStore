// @vitest-environment jsdom
import '../../test/dom';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { FlagNotice, FlagTags } from './ContentFlags';

const review = (verdict: 'OK' | 'SUSPECT' | 'MISMATCH' | 'UNKNOWN', reason = '') => ({
  verdict,
  reason,
  checkedAt: '2026-12-08T00:00:00Z',
});

afterEach(cleanup);

describe('AI review flags', () => {
  it('shows a mismatch tag and the AI reason', () => {
    const reason = 'Ảnh là máy giặt, tiêu đề ghi tủ lạnh';
    render(
      <>
        <FlagTags flags={[]} ai={review('MISMATCH', reason)} />
        <FlagNotice ai={review('MISMATCH', reason)} />
      </>,
    );
    expect(screen.getByText('Ảnh không khớp')).toBeTruthy();
    expect(
      screen.getByText(
        new RegExp(`Ảnh không khớp: ${reason}`),
      ),
    ).toBeTruthy();
  });

  it('asks for manual review when not all photos were inspected', () => {
    const ai = review('UNKNOWN', 'Chỉ đọc được 5/6 ảnh.');
    render(<><FlagTags flags={[]} ai={ai} /><FlagNotice ai={ai} /></>);
    expect(screen.getByText('Cần kiểm tra ảnh')).toBeTruthy();
    expect(screen.getByText(/Chỉ đọc được 5\/6 ảnh/)).toBeTruthy();
  });

  it('keeps the prohibited tag and shows nothing for OK', () => {
    const { container } = render(<FlagTags flags={[]} ai={review('OK')} />);
    expect(container.textContent).toBe('');
    render(<FlagTags flags={[]} ai={review('SUSPECT', 'Súng')} />);
    expect(screen.getByText('AI nghi hàng cấm')).toBeTruthy();
  });
});
