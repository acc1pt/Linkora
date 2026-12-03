import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppConfig } from '../src/config';

function withEnv(values: Record<string, string | undefined>, check: () => void) {
  const original = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    check();
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('生产环境缺少 SITE_URL 时拒绝启动，而不是回落到本地地址', () => {
  withEnv({ NODE_ENV: 'production', SITE_URL: undefined, ALLOW_INSECURE_HTTP: undefined }, () => {
    assert.throws(() => new AppConfig(), /SITE_URL/);
  });
});

test('开发环境缺少 SITE_URL 时回落到本地前端地址', () => {
  withEnv({ NODE_ENV: 'test', SITE_URL: undefined }, () => {
    assert.equal(new AppConfig().siteUrl.origin, 'http://127.0.0.1:5173');
  });
});

test('Cookie 名默认 linkora_session，可用 COOKIE_NAME 隔离同主机的多套实例', () => {
  withEnv({ COOKIE_NAME: undefined }, () => assert.equal(new AppConfig().cookieName, 'linkora_session'));
  withEnv({ COOKIE_NAME: '' }, () => assert.equal(new AppConfig().cookieName, 'linkora_session'));
  withEnv({ COOKIE_NAME: 'linkora_session_newui' }, () => assert.equal(new AppConfig().cookieName, 'linkora_session_newui'));
});

test('Cookie 名拒绝空格、分隔符和超长值', () => {
  for (const value of ['a b', 'a;b', 'a=b', 'x'.repeat(65)]) {
    withEnv({ COOKIE_NAME: value }, () => assert.throws(() => new AppConfig(), /COOKIE_NAME/));
  }
});
