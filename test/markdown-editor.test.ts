import { describe, expect, it } from 'vitest';
import { MAX_POST_CONTENT_LENGTH, MAX_POST_TITLE_LENGTH } from '@shared/constants';
import {
  continueMarkdown, formatMarkdown, insertBlock, insertLink, linkAt, markdownHeadings,
  markdownTable, replaceRange, tableAt,
  type Edit, type Format,
} from '@web/views/compose/markdown-edit';
import { readMarkdownFile } from '@web/views/compose/markdown-file';
import { useEditorHistory, type Snapshot } from '@web/views/compose/useEditorHistory';

function select(text: string, start = 0, end = text.length): Edit {
  return { text, start, end };
}
function caret(text: string, start = text.length): Edit {
  return select(text, start, start);
}
function selected(edit: Edit) {
  return edit.text.slice(edit.start, edit.end);
}

describe('Markdown source transformations', () => {
  it.each<[Format, string]>([
    ['bold', '**示例**'], ['italic', '*示例*'], ['strike', '~~示例~~'], ['code', '`示例`'],
    ['h1', '# 示例'], ['h2', '## 示例'], ['h3', '### 示例'], ['quote', '> 示例'],
    ['ordered', '1. 示例'], ['bullet', '- 示例'], ['task', '- [ ] 示例'], ['fence', '```\n示例\n```'],
  ])('toggles %s without accumulating markers', (style, expected) => {
    const on = formatMarkdown(select('示例'), style);
    expect(on.text).toBe(expected);
    expect(formatMarkdown(on, style).text).toBe('示例');
    expect(selected(formatMarkdown(caret(''), style))).not.toBe('');
  });

  it('distinguishes bold, italic and their combination, preserving exterior whitespace', () => {
    const strong = formatMarkdown(select('  阅读  '), 'bold');
    expect(strong.text).toBe('  **阅读**  ');
    expect(selected(strong)).toBe('阅读');
    const both = formatMarkdown(strong, 'italic');
    expect(both.text).toBe('  ***阅读***  ');
    expect(formatMarkdown(both, 'bold').text).toBe('  *阅读*  ');
    expect(formatMarkdown(both, 'italic')).toEqual(strong);
    expect(formatMarkdown(select('***阅读***'), 'bold').text).toBe('*阅读*');
  });

  it('formats several selected paragraphs without swallowing block prefixes', () => {
    const source = '## 主题\n\n- [x] 报名\n- 确认\n> 周五集合';
    const result = formatMarkdown(select(source), 'bold');
    expect(result.text).toBe('## **主题**\n\n- [x] **报名**\n- **确认**\n> **周五集合**');
    expect(formatMarkdown(result, 'bold').text).toBe(source);
    const heading = formatMarkdown(select('主题'), 'h2');
    expect(selected(heading)).toBe('主题');
    expect(formatMarkdown(heading, 'bold').text).toBe('## **主题**');
  });

  it('uses a longer fence for literal backticks and leaves neighbouring paragraphs intact', () => {
    const block = formatMarkdown(select('前文\n```\n后文', 3, 6), 'fence');
    expect(block.text).toBe('前文\n\n````\n```\n````\n\n后文');
    expect(selected(block)).toBe('```');
    for (const raw of ['a`b', '`首字符', '尾字符`']) {
      const escaped = formatMarkdown(select(raw), 'code');
      expect(selected(escaped)).toBe(raw);
      expect(formatMarkdown(escaped, 'code').text).toBe(raw);
    }
    expect(formatMarkdown(select('保留这段话'), 'rule').text).toBe('保留这段话\n\n---\n\n');
  });

  it('transforms whole intersected lines, excludes the next line, and converts styles in place', () => {
    const source = '之前\n今日阅读\n明日写作\n之后';
    const list = formatMarkdown(select(source, 4, source.indexOf('之后')), 'ordered');
    expect(list.text).toBe('之前\n1. 今日阅读\n2. 明日写作\n之后');
    expect(formatMarkdown(list, 'task').text).toBe('之前\n- [ ] 今日阅读\n- [ ] 明日写作\n之后');
    expect(formatMarkdown(list, 'ordered').text).toBe(source);
    expect(formatMarkdown(caret('## 文章', 4), 'h3')).toEqual(caret('### 文章', 5));
    expect(formatMarkdown(select('甲\n\n乙'), 'bullet').text).toBe('- 甲\n\n- 乙');
    expect(formatMarkdown(caret('\n正文', 0), 'h2').text).toBe('## 小标题\n正文');
  });

  it.each([
    ['9. 九', '9. 九\n10. '], ['2) 阅读', '2) 阅读\n3) '], ['  + 读', '  + 读\n  + '],
    ['- [x] 签到', '- [x] 签到\n- [ ] '], ['> 引用', '> 引用\n> '], ['> 2. 书', '> 2. 书\n> 3. '],
    ['1. 一\n2. ', '1. 一\n'], ['- [ ] ', ''], ['> ', ''], ['> - ', '> '],
    ['```js\n- 条目\n```\n1. 读', '```js\n- 条目\n```\n1. 读\n2. '],
  ])('continues or exits %j on Enter', (raw, expected) => {
    expect(continueMarkdown(caret(raw))).toEqual(caret(expected));
  });

  it('leaves native line breaks alone for selections, plain text and fenced code', () => {
    for (const edit of [select('1. 选项'), caret('正文'), caret('```text\n- 文本'),
      caret('~~~\n```\n1. 正文'), caret('1. 正文', 3)]) expect(continueMarkdown(edit)).toBeNull();
  });

  it('encodes URL parentheses, escapes link labels and follows the reader URL policy', () => {
    expect(insertLink(select('说明'), '图[一]', 'https://example.org/a(b)')?.text)
      .toBe('[图\\[一\\]](https://example.org/a%28b%29)');
    expect(insertLink(caret(''), '校内', '/articles')?.text).toBe('[校内](/articles)');
    for (const url of ['错误地址', 'https://', 'https://?foo', '//example.org', '']) {
      expect(insertLink(caret(''), '链接', url)).toBeNull();
    }
  });

  it('finds headings outside fenced examples at the correct UTF-16 offsets', () => {
    const text = '开场🌿\n\n## 第一节\n\n```text\n## 示例\n```\n\n### **第二节**\n\n~~~\n# 示例\n~~~';
    expect(markdownHeadings(text)).toEqual([
      { title: '第一节', level: 2, offset: text.indexOf('## 第一节') },
      { title: '第二节', level: 3, offset: text.indexOf('### **第二节**') },
    ]);
  });

  it('edits one link in place and does not turn an image into a link', () => {
    const text = '看[活动](/old)和[书单](/books)。';
    const link = linkAt(caret(text, 3))!;
    expect(link).toMatchObject({ label: '活动', url: '/old' });
    expect(insertLink(link.range, link.label, '/new')?.text).toBe('看[活动](/new)和[书单](/books)。');
    expect(linkAt(caret('![封面](/image)', 3))).toBeUndefined();
    expect(linkAt(caret('```\n[活动](/old)', 7))).toBeUndefined();
  });

  it('roundtrips an existing table with alignment and escaped content without consuming prose', () => {
    const rows = [['段落', '标题'], ['A\\B', '阅读 | 写作']];
    const original = markdownTable(rows, [':---', '---:']);
    const text = '前文\n\n' + original + '\n\n后文';
    const table = tableAt(caret(text, text.indexOf('阅读')))!;
    expect(table.cells).toEqual(rows);
    expect(markdownTable(table.cells, table.separators)).toBe(original);
    table.cells[1][1] = '阅读';
    expect(replaceRange(table.range, markdownTable(table.cells, table.separators)).text)
      .toBe('前文\n\n| 段落 | 标题 |\n| :--- | ---: |\n| A\\\\B | 阅读 |\n\n后文');
    expect(tableAt(caret('```\n' + original, 7))).toBeUndefined();
    expect(tableAt(select(text))).toBeUndefined();
  });

  it('converts rows to GFM, keeping pipes and blank headings inside their cells', () => {
    const table = markdownTable([['日期', ''], ['周五', '阅读 | 写作']]);
    expect(table).toBe('| 日期 | 列 2 |\n| --- | --- |\n| 周五 | 阅读 \\| 写作 |');
    expect(insertBlock(caret('文末'), table).text).toBe('文末\n\n' + table);
  });
});

describe('Markdown files', () => {
  it('imports a UTF-8 BOM, normalizes newlines, and separates only a leading H1', async () => {
    const doc = new File(['\ufeff# 读书会\r\n\r\n## 计划\r\n\r\n# 另一个标题\r\n'], '笔记.MD');
    expect(await readMarkdownFile(doc, '原先')).toEqual({ title: '读书会', text: '## 计划\n\n# 另一个标题\n' });
    const note = new File(['## 保留小标题'], '随笔.markdown');
    expect((await readMarkdownFile(note, '')).title).toBe('随笔');
    expect(await readMarkdownFile(note, '保留文章名')).toEqual({ title: '保留文章名', text: '## 保留小标题' });
  });

  it('rejects unreadable and over-limit input without truncation', async () => {
    for (const file of [
      new File(['内容'], 'draft.pdf'), new File([' \n'], 'empty.md'),
      new File(['文字\0内容'], 'binary.md'), new File([Uint8Array.from([0xff, 0xfe])], 'legacy.md'),
      new File(['# ' + '标'.repeat(MAX_POST_TITLE_LENGTH + 1) + '\n\n正文'], 'title.md'),
      new File(['正'.repeat(MAX_POST_CONTENT_LENGTH + 1)], 'body.md'),
    ]) await expect(readMarkdownFile(file, '')).rejects.toThrow();
    const full = '文'.repeat(MAX_POST_CONTENT_LENGTH);
    expect((await readMarkdownFile(new File([full], '文章.md'), '')).text).toBe(full);
  });
});

it('merges adjacent typing only, drops divergent redo and bounds undo in memory', () => {
  const history = useEditorHistory('标题', '');
  const snap = (text: string): Snapshot => ({ ...caret(text), title: '标题', field: 'body', scrollTop: 0 });
  history.record(snap('a'), 'insertText');
  history.record(snap('ab'), 'insertText');
  history.record(snap('ab!'), 'insertFromPaste');
  expect(history.step(false)?.text).toBe('ab');
  expect(history.step(false)?.text).toBe('');
  expect(history.step(true)?.text).toBe('ab');
  history.record(snap('abc'), 'insertText');
  expect(history.canRedo.value).toBe(false);
  for (let i = 0; i < 120; ++i) history.record(snap(String(i)));
  for (let i = 0; i < 100; ++i) expect(history.step(false)).toBeDefined();
  expect(history.canUndo.value).toBe(false);
});
