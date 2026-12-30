import { describe, expect, it } from 'vitest';
import { parsePageRange } from '../reader/page-range';

const pages = (text: string, count = 20) => {
  const result = parsePageRange(text, count);
  if (!result.ok) throw new Error(result.message);
  return result.pages;
};
const refusal = (text: string, count = 20) => {
  const result = parsePageRange(text, count);
  if (result.ok) throw new Error(`accepted ${text}`);
  return result.message;
};

describe('parsePageRange', () => {
  it('reads a single page, a range and a list into real page numbers', () => {
    expect(pages('5')).toEqual([5]);
    expect(pages('3-6')).toEqual([3, 4, 5, 6]);
    expect(pages('1-2, 9, 12–13')).toEqual([1, 2, 9, 12, 13]);
  });

  it('sorts and merges overlaps so each page is exported once, in order', () => {
    expect(pages('8-10, 2, 9-11')).toEqual([2, 8, 9, 10, 11]);
  });

  it('treats a range covering the whole Document as every page', () => {
    const result = parsePageRange('1-20', 20);
    expect(result).toEqual({ ok: true, pages: null, count: 20 });
  });

  it('counts the pages it selected', () => {
    expect(parsePageRange('3-6, 9', 20)).toMatchObject({ ok: true, count: 5 });
  });

  it('refuses an empty range and says what to type', () => {
    expect(refusal('   ')).toMatch(/enter .*page/i);
  });

  it('refuses a reversed range, naming it', () => {
    expect(refusal('7-3')).toMatch(/7-3.*(start|before|reversed|lower)/i);
  });

  it('refuses page zero', () => {
    expect(refusal('0')).toMatch(/starts at 1/i);
    expect(refusal('0-4')).toMatch(/starts at 1/i);
  });

  it('refuses a page past the end, with the Document length', () => {
    expect(refusal('18-25', 20)).toMatch(/20/);
    expect(refusal('21', 20)).toMatch(/20/);
  });

  it('refuses text that is not pages', () => {
    expect(refusal('abc')).toMatch(/abc/);
    expect(refusal('1-')).toMatch(/1-/);
    expect(refusal('2.5')).toMatch(/2\.5/);
    expect(refusal('1,,3')).toMatch(/enter .*page/i);
  });
});
