import qrcode from 'qrcode-generator';
import { extractPlainExcerpt } from '@shared/excerpt';
import type { PostItem } from '@web/api/client';
import { formatShanghaiFull } from '@web/utils/format';

const ink = '#192f50';
const blue = '#376bb3';

// Measure with the same canvas and font that will be exported. Stop once the card is full.
function lines(ctx: CanvasRenderingContext2D, text: string, width: number, max: number) {
  const rows: string[] = [];
  let row = '';
  for (const char of text) {
    if (ctx.measureText(row + char).width > width) {
      if (rows.length === max - 1) {
        const chars = Array.from(row);
        while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop();
        return [...rows, chars.join('') + '…'];
      }
      rows.push(row);
      row = '';
    }
    if (row || char !== ' ') row += char;
  }
  if (row) rows.push(row);
  return rows;
}

function drawCode(ctx: CanvasRenderingContext2D, url: string) {
  const code = qrcode(0, 'M');
  code.addData(url);
  code.make();
  const count = code.getModuleCount();
  // Use integer pixels and leave at least four modules of white space around the code.
  const unit = Math.floor(280 / (count + 8));
  const pad = Math.floor((280 - count * unit) / 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(570, 730, 280, 280);
  ctx.fillStyle = ink;
  for (let y = 0; y < count; y++) {
    for (let x = 0; x < count; x++) {
      if (code.isDark(y, x)) ctx.fillRect(570 + pad + x * unit, 730 + pad + y * unit, unit, unit);
    }
  }
}

export function renderPostCard(post: PostItem, site: string, url: string): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 900;
  canvas.height = 1050;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法绘制分享卡片');
  const font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  ctx.fillStyle = '#f7fbff';
  ctx.fillRect(0, 0, 900, 1050);
  ctx.fillStyle = '#dbe9f8';
  for (let y = 168; y < 725; y += 78) ctx.fillRect(0, y, 900, 2);

  // A paper plane on the top margin of a ruled page.
  ctx.fillStyle = blue;
  ctx.beginPath();
  ctx.moveTo(699, 73);
  ctx.lineTo(836, 32);
  ctx.lineTo(792, 146);
  ctx.lineTo(761, 99);
  ctx.lineTo(808, 55);
  ctx.lineTo(745, 90);
  ctx.fill();
  ctx.font = `bold 40px ${font}`;
  ctx.fillText(lines(ctx, site, 606, 1)[0] ?? '', 62, 104);

  const title = post.postKind === 'moment' ? '' : post.title?.trim();
  const excerpt = extractPlainExcerpt(post.content, 240);
  const lead = title || excerpt || '查看帖子';
  ctx.font = `bold 56px ${font}`;
  const headline = lines(ctx, lead, 776, title ? 2 : 5);
  ctx.fillStyle = ink;
  headline.forEach((text, i) => ctx.fillText(text, 62, 306 + i * 78));
  if (title && excerpt && title !== excerpt) {
    ctx.font = `40px ${font}`;
    lines(ctx, excerpt, 776, 5 - headline.length).forEach((text, i) => {
      ctx.fillText(text, 62, 306 + (headline.length + i) * 78);
    });
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 730, 900, 320);
  ctx.fillStyle = ink;
  ctx.font = `bold 37px ${font}`;
  // Owner responses may contain the real author of an anonymous post. Never use the staff label.
  const author = post.isAnonymous ? '匿名用户' : post.authorName || '用户';
  ctx.fillText(lines(ctx, author, 480, 1)[0] ?? '', 62, 821);
  ctx.fillStyle = '#526786';
  ctx.font = `30px ${font}`;
  ctx.fillText(formatShanghaiFull(post.publishedAt || post.createdAt).slice(0, 10), 62, 875);
  ctx.fillStyle = blue;
  ctx.font = `bold 34px ${font}`;
  ctx.fillText(post.poll?.options.length ? '扫码查看投票' : '扫码看全文', 62, 969);
  drawCode(ctx, url);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('图片生成失败')), 'image/png');
  });
}
