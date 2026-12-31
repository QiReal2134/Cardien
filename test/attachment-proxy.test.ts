import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ATTACHMENT_VERIFY_TIMEOUT_MS, MAX_ATTACHMENT_SIZE_BYTES } from '@shared/constants';

const conf = readFileSync('deploy/nginx.conf', 'utf8').replace(/#.*$/gm, '');
const api = conf.match(/location\s+\/api\/\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? '';
const local = api.match(/location\s+\^~\s+\/api\/upload\/local-put\/\s*\{([^{}]*)\}/)?.[1] ?? '';
const complete = api.match(/location\s+=\s+\/api\/upload\/complete\s*\{([^{}]*)\}/)?.[1] ?? '';
const review = api.match(/location\s+=\s+\/api\/admin\/post-status\s*\{([^{}]*)\}/)?.[1] ?? '';
const privateRead = api.match(/location\s+\^~\s+\/api\/upload\/local-private\/\s*\{([^{}]*)\}/)?.[1] ?? '';

it('streams local uploads with the storage ceiling while retaining normal API limits', () => {
  expect(local).toContain(`client_max_body_size ${MAX_ATTACHMENT_SIZE_BYTES / 1024 ** 3}g;`);
  expect(local).toContain('proxy_request_buffering off;');
  expect(local).toContain('access_log off;');
  expect(api.replace(local, '')).not.toMatch(/client_max_body_size|proxy_request_buffering/);
  expect(conf).toContain('client_max_body_size 512k;');
  expect(conf).toMatch(/location\s+=\s+\/api\/toys\/transfer\/file\s*\{[^}]*client_max_body_size 11m;/);
});

it('proxies uploads and verification with the API headers and a longer verification timeout', () => {
  expect(api).toContain('proxy_http_version 1.1;');
  expect(api).toContain('proxy_set_header EO-Connecting-IP $remote_addr;');
  expect(api).toContain('error_page 413 =413 @api_payload_too_large;');
  for (const route of [local, privateRead, complete, review]) {
    expect(route).toContain('proxy_pass http://cardien_api;');
    expect(route).not.toMatch(/proxy_set_header|proxy_http_version|error_page/);
  }
  expect(privateRead).toContain('access_log off;');
  for (const route of [complete, review]) {
    expect(route).toContain(`proxy_read_timeout ${ATTACHMENT_VERIFY_TIMEOUT_MS / 1000}s;`);
  }
});
