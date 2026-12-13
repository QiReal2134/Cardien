import { MAX_POST_CONTENT_LENGTH, MAX_POST_TITLE_LENGTH } from '@shared/constants';

export const markdownExtension = /\.(?:md|markdown)$/i;

export async function readMarkdownFile(file: File, currentTitle: string) {
  if (!markdownExtension.test(file.name)) throw new Error('请选择 .md 或 .markdown 文件');
  if (file.size > (MAX_POST_CONTENT_LENGTH + MAX_POST_TITLE_LENGTH + 8) * 4) {
    throw new Error('正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
  }
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).replace(/\r\n?/g, '\n');
  } catch {
    throw new Error('无法读取 UTF-8 文本');
  }
  if (source.includes('\0')) throw new Error('请选择 Markdown 文本');
  const heading = /^#[ \t]+([^\n]+)(?:\n\n?|$)/.exec(source);
  const title = heading?.[1].trim() || currentTitle || file.name.replace(markdownExtension, '');
  const text = source.slice(heading?.[0].length ?? 0);
  if (!text.trim() && !heading) throw new Error('文件内容为空');
  if (title.length > MAX_POST_TITLE_LENGTH) throw new Error('标题不能超过 ' + MAX_POST_TITLE_LENGTH + ' 字');
  if (text.length > MAX_POST_CONTENT_LENGTH) throw new Error('正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
  return { title, text };
}

export function downloadMarkdown(title: string, text: string) {
  const name = title.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  const blob = new Blob([title.trim() ? '# ' + title.trim() + '\n\n' : '', text], { type: 'text/markdown;charset=utf-8' });
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = (name || '未命名') + '.md';
  anchor.click();
  // Some browsers fetch the object URL after the click task finishes.
  window.setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}
