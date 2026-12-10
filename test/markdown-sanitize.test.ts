// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderSafeMarkdown } from '@web/utils/markdown';

describe('renderSafeMarkdown (DOMPurify XSS & CSS-injection hardening)', () => {
  it('returns empty string for empty or whitespace-only input', () => {
    expect(renderSafeMarkdown('')).toBe('');
    expect(renderSafeMarkdown('   \n\t  ')).toBe('');
  });

  it('strips dangerous tags (script, iframe, svg, math, style, form, object, embed)', () => {
    const html = renderSafeMarkdown(
      [
        '<script>alert(1)</script>',
        '<iframe src="https://evil.example"></iframe>',
        '<svg onload="alert(2)"><circle r="10"/></svg>',
        '<math><mi>x</mi></math>',
        '<style>body{display:none}</style>',
        '<form action="https://evil.example"><button>Submit</button></form>',
        '<object data="https://evil.example/x.swf"></object>',
        '<embed src="https://evil.example/x.swf">',
        'Safe text',
      ].join('\n'),
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/<svg/i);
    expect(html).not.toMatch(/<math/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/<form/i);
    expect(html).not.toMatch(/<object/i);
    expect(html).not.toMatch(/<embed/i);
    expect(html).not.toContain('alert(');
    expect(html).toContain('Safe text');
  });

  it('strips inline event handlers (onerror, onclick, onmouseover)', () => {
    const html = renderSafeMarkdown(
      '<img src="https://example.com/pic.png" onerror="alert(1)"><a href="https://example.com" onclick="alert(2)">link</a>',
    );
    expect(html).not.toMatch(/\sonerror\s*=/i);
    expect(html).not.toMatch(/\sonclick\s*=/i);
    expect(html).toContain('https://example.com/pic.png');
    expect(html).toContain('https://example.com');
  });

  it('blocks javascript:, vbscript:, and data:text/html URLs in links and images', () => {
    const html = renderSafeMarkdown(
      [
        '[click](javascript:alert(1))',
        '<a href="JaVaScRiPt:alert(2)">mixed</a>',
        '<a href="vbscript:msgbox(1)">vb</a>',
        '<a href="data:text/html,<script>alert(3)</script>">data</a>',
        '<img src="javascript:alert(4)" alt="bad">',
        '<img src="data:image/svg+xml,<svg onload=alert(5)>" alt="svg">',
      ].join('\n'),
    );
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/vbscript:/i);
    expect(html).not.toMatch(/data:text\/html/i);
    expect(html).not.toMatch(/data:image\/svg/i);
    expect(html).not.toMatch(/<img/i);
  });

  it('strips CSS classes from non-code elements and restricts code classes to language-*', () => {
    const html = renderSafeMarkdown(
      '<p class="fixed inset-0 z-50">overlay</p><span class="phish-modal">hi</span><code class="language-ts evil-class language_bad">const a = 1;</code>',
    );
    expect(html).not.toContain('fixed');
    expect(html).not.toContain('inset-0');
    expect(html).not.toContain('phish-modal');
    expect(html).not.toContain('evil-class');
    expect(html).not.toContain('language_bad');
    expect(html).toContain('class="language-ts"');
  });

  it('removes non-checkbox inputs and disables task-list checkboxes', () => {
    const html = renderSafeMarkdown(
      '- [x] done item\n- [ ] todo item\n\n<input type="text" value="phish"><input type="password">',
    );
    expect(html).not.toMatch(/type="text"/i);
    expect(html).not.toMatch(/type="password"/i);
    expect(html).toMatch(/<input[^>]*type="checkbox"/i);
    expect(html).toMatch(/<input[^>]*disabled/i);
  });

  it('enforces safe link and image attributes (noopener noreferrer, lazy, no-referrer)', () => {
    const html = renderSafeMarkdown(
      '[ext](https://example.com/page) and ![img](https://example.com/a.webp)',
    );
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('decoding="async"');
    expect(html).toContain('referrerpolicy="no-referrer"');
  });

  it('returns consistent sanitized output from LRU cache', () => {
    const input = '**bold** and <script>evil()</script> `code`';
    const first = renderSafeMarkdown(input);
    const second = renderSafeMarkdown(input);
    expect(second).toBe(first);
    expect(first).toContain('<strong>bold</strong>');
    expect(first).not.toContain('<script');
  });
});
