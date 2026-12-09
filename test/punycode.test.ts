import { describe, expect, it } from 'vitest';
import { decodePunycodeLabel, formatUnicodeUrl, punycodeToUnicodeDomain } from '@web/utils/punycode';

describe('RFC 3492 punycodeToUnicodeDomain', () => {
  it('converts Chinese punycode domain xn--ehq42h.cn to 三初.cn', () => {
    expect(punycodeToUnicodeDomain('xn--ehq42h.cn')).toBe('三初.cn');
    expect(punycodeToUnicodeDomain('XN--EHQ42H.cn')).toBe('三初.cn');
  });

  it('handles mixed ASCII and punycode subdomains', () => {
    expect(punycodeToUnicodeDomain('wall.xn--ehq42h.cn')).toBe('wall.三初.cn');
    expect(punycodeToUnicodeDomain('xn--ehq42h.xn--fiqs8s')).toBe('三初.中国');
    expect(punycodeToUnicodeDomain('sub.xn--ehq42h.example.com')).toBe('sub.三初.example.com');
  });

  it('leaves plain ASCII domains untouched', () => {
    expect(punycodeToUnicodeDomain('cardien.example.com')).toBe('cardien.example.com');
    expect(punycodeToUnicodeDomain('localhost')).toBe('localhost');
    expect(punycodeToUnicodeDomain('')).toBe('');
  });

  it('falls back safely on invalid punycode labels', () => {
    expect(decodePunycodeLabel('!!!')).toBeNull();
    expect(punycodeToUnicodeDomain('xn--!!!.cn')).toBe('xn--!!!.cn');
  });

  it('formats full URLs and origins with Unicode hostnames', () => {
    expect(formatUnicodeUrl('https://xn--ehq42h.cn')).toBe('https://三初.cn');
    expect(formatUnicodeUrl('https://wall.xn--ehq42h.cn:8443/?invite=ABCD1234')).toBe(
      'https://wall.三初.cn:8443/?invite=ABCD1234'
    );
    expect(formatUnicodeUrl('https://xn--ehq42h.cn/toys/quiz/123456')).toBe(
      'https://三初.cn/toys/quiz/123456'
    );
  });
});
