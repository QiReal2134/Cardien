import { describe, expect, it } from 'vitest';
import {
  buildAliyunRpcBody,
  moderateImageWithAliyun,
  moderateTextWithAliyun,
  type AliyunGreenConfig,
} from '@server/services/moderation/aliyun-green';
import { MemoryKvStore } from '@server/services/cache-kv';

const CONFIG: AliyunGreenConfig = {
  accessKeyId: 'AK_TEST',
  accessKeySecret: 'SK_TEST',
  dailyTextLimit: 100,
  dailyImageLimit: 100,
  kv: new MemoryKvStore(),
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function captureFetch(body: unknown, status = 200) {
  const calls: string[] = [];
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(init?.body ?? ''));
    return jsonResponse(body, status);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('aliyun-green signature', () => {
  it('percent-encodes ! \' ( ) as Alibaba RPC V1 requires', () => {
    // Regression: URLs containing "!" produced SignatureDoesNotMatch against the live API.
    // The body carries a single-encoded value; the string-to-sign re-encodes it (%2521).
    const body = buildAliyunRpcBody({
      accessKeyId: 'AK',
      accessKeySecret: 'SK',
      action: 'ImageModeration',
      version: '2022-03-02',
      params: { ServiceParameters: '{"imageUrl":"https://x/a_!!b.png"}' },
      timestamp: new Date('2026-12-06T14:48:30Z'),
      nonce: 'fixed-nonce',
    });
    expect(body).toContain('%21%21');
    expect(body).not.toContain('!');
  });

  it('encodes parentheses and single quotes', () => {
    const body = buildAliyunRpcBody({
      accessKeyId: 'AK',
      accessKeySecret: 'SK',
      action: 'TextModeration',
      version: '2022-03-02',
      params: { ServiceParameters: '{"content":"a(b)c\'d"}' },
      timestamp: new Date('2026-12-06T14:48:30Z'),
      nonce: 'fixed-nonce',
    });
    expect(body).toContain('%28');
    expect(body).toContain('%29');
    expect(body).toContain('%27');
  });

  it('sorts parameters and appends Signature last', () => {
    const body = buildAliyunRpcBody({
      accessKeyId: 'AK',
      accessKeySecret: 'SK',
      action: 'TextModeration',
      version: '2022-03-02',
      params: {},
      timestamp: new Date('2026-12-06T14:48:30Z'),
      nonce: 'fixed-nonce',
    });
    const keys = body.split('&').map((p) => p.split('=')[0]);
    expect(keys[0]).toBe('AccessKeyId');
    expect(keys[keys.length - 1]).toBe('Signature');
  });
});

describe('moderateTextWithAliyun', () => {
  it('reads lowercase labels/reason from the real API shape', async () => {
    // Regression: the live API returns lowercase `labels` / `reason`; reading
    // PascalCase silently yielded no risk tags forever.
    const { fn } = captureFetch({
      Code: 200,
      Message: 'OK',
      RequestId: 'req-1',
      Data: {
        labels: 'ad',
        descriptions: '疑似广告内容',
        reason: '{"riskLevel":"medium","riskTips":"广告_引流类","riskWords":"加我,加我微信"}',
      },
    });
    const res = await moderateTextWithAliyun({ ...CONFIG, fetchFn: fn }, { content: '加我微信' });
    expect(res.skipped).toBe(false);
    expect(res.decision).toBe('review');
    expect(res.label).toBe('ad');
    expect(res.riskTags).toContain('spam');
    expect(res.riskWords).toEqual(['加我', '加我微信']);
  });

  it('still accepts PascalCase labels/reason', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Data: { Labels: 'ad', Reason: '{"riskLevel":"high","riskTips":"t","riskWords":"x"}' },
    });
    const res = await moderateTextWithAliyun({ ...CONFIG, fetchFn: fn }, { content: 'hi' });
    expect(res.decision).toBe('block');
    expect(res.riskTags).toContain('spam');
  });

  it('treats an empty label set as pass', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Message: 'OK',
      Data: { reason: '', descriptions: '', labels: '' },
    });
    const res = await moderateTextWithAliyun({ ...CONFIG, fetchFn: fn }, { content: '正常内容' });
    expect(res.decision).toBe('pass');
    expect(res.riskTags).toEqual([]);
  });

  it('uses chat_detection for private chat', async () => {
    const { fn, calls } = captureFetch({ Code: 200, Data: { labels: '', reason: '' } });
    await moderateTextWithAliyun({ ...CONFIG, fetchFn: fn }, { content: 'hi', isChat: true });
    expect(decodeURIComponent(calls[0])).toContain('chat_detection');
  });

  it('skips without calling the API when no credentials are configured', async () => {
    const { fn, calls } = captureFetch({ Code: 200 });
    const res = await moderateTextWithAliyun(
      { fetchFn: fn },
      { content: 'hi' },
    );
    expect(res.skipped).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('enforces the daily text quota without calling the API', async () => {
    const { fn, calls } = captureFetch({ Code: 200, Data: { labels: '', reason: '' } });
    const cfg = { ...CONFIG, fetchFn: fn, dailyTextLimit: 1, kv: new MemoryKvStore() };
    await moderateTextWithAliyun(cfg, { content: 'a' });
    const second = await moderateTextWithAliyun(cfg, { content: 'b' });
    expect(second.quotaExceeded).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('never calls the API when the limit is 0 (provider disabled)', async () => {
    const { fn, calls } = captureFetch({ Code: 200 });
    const res = await moderateTextWithAliyun(
      { ...CONFIG, fetchFn: fn, dailyTextLimit: 0 },
      { content: 'hi' },
    );
    expect(res.skipped).toBe(true);
    expect(res.quotaExceeded).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('rejects over-long text before calling the API', async () => {
    const { fn, calls } = captureFetch({ Code: 200 });
    const res = await moderateTextWithAliyun({ ...CONFIG, fetchFn: fn }, {
      content: '字'.repeat(601),
    });
    expect(res.failed).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('applies failPolicy on a non-200 business code', async () => {
    const { fn } = captureFetch({ Code: 408, Message: 'not open' });
    const res = await moderateTextWithAliyun(
      { ...CONFIG, fetchFn: fn, failPolicy: 'review' },
      { content: 'hi' },
    );
    expect(res.failed).toBe(true);
    expect(res.decision).toBe('review');
  });
});

describe('moderateImageWithAliyun', () => {
  it('sends inline bytes as imageBase64Str', async () => {
    // Regression: `imageContent` is rejected by the live API with
    // "parameter is null(imageUrl、ossBucketName)".
    const { fn, calls } = captureFetch({
      Code: 200,
      Msg: 'success',
      Data: { RiskLevel: 'none', Result: [{ Label: 'nonLabel', RiskLevel: 'none' }] },
    });
    await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    const decoded = decodeURIComponent(calls[0]);
    expect(decoded).toContain('imageBase64Str');
    expect(decoded).not.toContain('imageContent=');
  });

  it('prefers imageUrl when both are supplied', async () => {
    const { fn, calls } = captureFetch({ Code: 200, Data: { RiskLevel: 'none', Result: [] } });
    await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageUrl: 'https://example.com/a.png',
      imageContentBase64: 'QUJD',
    });
    const decoded = decodeURIComponent(calls[0]);
    expect(decoded).toContain('imageUrl');
    expect(decoded).not.toContain('imageBase64Str');
  });

  it('maps per-label RiskLevel to a decision', async () => {
    // Regression: the enhanced edition returns `RiskLevel`, not numeric `Confidence`.
    const { fn } = captureFetch({
      Code: 200,
      Msg: 'success',
      Data: {
        RiskLevel: 'high',
        Result: [{ Label: 'porn', RiskLevel: 'high', Description: '色情' }],
      },
    });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    expect(res.decision).toBe('block');
    expect(res.label).toBe('porn');
    expect(res.riskTags).toContain('nsfw');
  });

  it('maps medium RiskLevel to review', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Data: {
        RiskLevel: 'medium',
        Result: [{ Label: 'ad', RiskLevel: 'medium' }],
      },
    });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    expect(res.decision).toBe('review');
    expect(res.riskTags).toContain('spam');
  });

  it('treats nonLabel as pass', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Msg: 'success',
      Data: {
        RiskLevel: 'none',
        Result: [{ Description: '未检测出风险', Label: 'nonLabel', RiskLevel: 'none' }],
      },
    });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    expect(res.decision).toBe('pass');
    expect(res.riskTags).toEqual([]);
  });

  it('honours the top-level RiskLevel when labels carry no verdict', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Data: { RiskLevel: 'high', Result: [{ Label: 'porn' }] },
    });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    expect(res.decision).toBe('block');
  });

  it('still supports the numeric Confidence shape', async () => {
    const { fn } = captureFetch({
      Code: 200,
      Data: { Result: [{ Label: 'porn', Confidence: 95 }] },
    });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {
      imageContentBase64: 'QUJD',
    });
    expect(res.decision).toBe('block');
  });

  it('skips without calling the API when neither url nor base64 is given', async () => {
    const { fn, calls } = captureFetch({ Code: 200 });
    const res = await moderateImageWithAliyun({ ...CONFIG, fetchFn: fn }, {});
    expect(res.skipped).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('enforces the daily image quota without calling the API', async () => {
    const { fn, calls } = captureFetch({
      Code: 200,
      Data: { RiskLevel: 'none', Result: [] },
    });
    const cfg = { ...CONFIG, fetchFn: fn, dailyImageLimit: 1, kv: new MemoryKvStore() };
    await moderateImageWithAliyun(cfg, { imageContentBase64: 'QUJD' });
    const second = await moderateImageWithAliyun(cfg, { imageContentBase64: 'QUJD' });
    expect(second.quotaExceeded).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('applies failPolicy when the API returns an error code', async () => {
    const { fn } = captureFetch({ Code: 400, Msg: 'parameter is null(imageUrl、ossBucketName)' });
    const res = await moderateImageWithAliyun(
      { ...CONFIG, fetchFn: fn, failPolicy: 'review' },
      { imageContentBase64: 'QUJD' },
    );
    expect(res.failed).toBe(true);
    expect(res.decision).toBe('review');
  });
});
