import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import React from 'react';
import { create } from 'react-test-renderer';

import { TelegramConfigStore } from '../../../src/channels/telegram/config-store.mjs';
import { TelegramController } from '../../../src/channels/telegram/telegram-controller.mjs';
import { TelegramApi } from '../../../src/channels/telegram/telegram-api.mjs';
import {
  createTelegramHttpTransport,
  maskTelegramProxy,
  normalizeTelegramProxy,
} from '../../../src/channels/telegram/telegram-http.mjs';
import { TelegramRuntime } from '../../../src/channels/telegram/telegram-runtime.mjs';
import { createTelegramRpcHandler, TELEGRAM_ENDPOINTS } from '../../../plugin-src/host/channels/telegram/rpc.mjs';
import {
  TelegramCredentialPanel,
  TelegramProxySettings,
  normalizeClientProxy,
} from '../../../plugin-src/client/channels/telegram/proxy-settings.js';

const TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123456';

function credentials() {
  const values = new Map();
  return {
    async resolve(ref) {
      return values.has(ref) ? { value: values.get(ref), source: 'test' } : undefined;
    },
    async set(ref, value) { values.set(ref, value); },
    async unset(ref) { values.delete(ref); },
  };
}

async function listen(server) {
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return server.address().port;
}

async function close(server) {
  await new Promise((resolvePromise, rejectPromise) => {
    server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
  });
}

test('normalizeTelegramProxy validates http, https and socks5 URLs; maskTelegramProxy hides credentials', () => {
  assert.equal(normalizeTelegramProxy(''), '');
  assert.equal(normalizeTelegramProxy(undefined), '');
  assert.equal(normalizeTelegramProxy('  http://127.0.0.1:7890  '), 'http://127.0.0.1:7890');
  assert.equal(normalizeTelegramProxy('https://proxy.example:8443'), 'https://proxy.example:8443');
  assert.equal(normalizeTelegramProxy('socks5://user:pa%40ss@127.0.0.1:1080'),
    'socks5://user:pa%40ss@127.0.0.1:1080');
  assert.equal(maskTelegramProxy('socks5://user:pa%40ss@127.0.0.1:1080'),
    'socks5://***@127.0.0.1:1080');
  assert.equal(maskTelegramProxy('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');

  for (const invalid of [
    'ftp://127.0.0.1:21', '127.0.0.1:7890', 'http://', 'http://127.0.0.1:7890/path',
    'http://127.0.0.1:7890?a=1', 'http://127.0.0.1:7890#hash', 'x'.repeat(1_025),
  ]) {
    assert.throws(() => normalizeTelegramProxy(invalid), TypeError, invalid);
  }
  assert.equal(normalizeClientProxy('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.throws(() => normalizeClientProxy('not a url'), TypeError);
});

test('a saved proxy actually carries Telegram API traffic through an authenticated CONNECT proxy', async () => {
  const target = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true, result: { id: 123456789, is_bot: true } }));
  });
  const targetPort = await listen(target);
  const seen = [];
  const proxy = createServer();
  proxy.on('connect', (request, clientSocket, head) => {
    seen.push({ url: request.url, auth: request.headers['proxy-authorization'] });
    const upstream = netConnect(targetPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  // NO_PROXY must not bypass an explicitly saved per-bot proxy.
  const savedNoProxy = process.env.no_proxy;
  process.env.no_proxy = 'telegram-proxy.test,127.0.0.1,localhost';
  const transport = createTelegramHttpTransport({
    proxy: `http://alice:secret@127.0.0.1:${proxyPort}`,
  });
  try {
    const api = new TelegramApi({
      token: TOKEN,
      baseUrl: `http://telegram-proxy.test:${targetPort}`,
      fetchImpl: transport.fetchImpl,
      FormDataImpl: transport.FormDataImpl,
    });
    const bot = await api.getMe();
    assert.equal(bot.id, 123456789);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, `telegram-proxy.test:${targetPort}`);
    assert.equal(seen[0].auth, `Basic ${Buffer.from('alice:secret').toString('base64')}`);
  } finally {
    await transport.destroy();
    if (savedNoProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = savedNoProxy;
    await close(proxy);
    await close(target);
  }
});

async function controllerFixture(t, {
  inspectToken = async () => ({ platformId: '123456789', name: 'Harness Telegram', username: 'harness_bot' }),
  createHttpTransport,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-telegram-proxy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const configStore = await new TelegramConfigStore(configPath).load();
  const runtimeRecords = [];
  const controller = new TelegramController({
    credentials: credentials(),
    configStore,
    inspectToken,
    createHttpTransport,
    createRuntime: async ({ botId, config }) => {
      runtimeRecords.push({ botId, config: structuredClone(config) });
      return {
        status: { ready: true, connectionState: 'connected', harnessReachable: true, lastCheckedAt: 10 },
        async start() {},
        async stop() {},
      };
    },
  });
  return { configPath, configStore, controller, runtimeRecords };
}

test('bindCredentials verifies the token through the proxy and saves it before the runtime starts', async (t) => {
  const inspectOptions = [];
  const { configPath, controller, configStore, runtimeRecords } = await controllerFixture(t, {
    inspectToken: async (token, options) => {
      inspectOptions.push(options);
      return { platformId: '123456789', name: 'Harness Telegram', username: 'harness_bot' };
    },
  });
  const bound = await controller.bindCredentials({
    token: TOKEN,
    proxy: 'http://user:pass@127.0.0.1:7890',
  });
  const botId = bound.bots[0].botId;
  assert.deepEqual(inspectOptions, [{ proxy: 'http://user:pass@127.0.0.1:7890' }]);
  assert.equal(runtimeRecords[0].config.proxy, 'http://user:pass@127.0.0.1:7890');
  assert.equal(bound.bots[0].proxy, 'http://***@127.0.0.1:7890');
  assert.doesNotMatch(JSON.stringify(bound), /pass/);

  const reloaded = await new TelegramConfigStore(configPath).load();
  assert.equal(reloaded.get(botId).proxy, 'http://user:pass@127.0.0.1:7890');
});

test('setProxy persists, clears and masks the per-bot proxy through RPC', async (t) => {
  const { configPath, controller, runtimeRecords } = await controllerFixture(t);
  const bound = await controller.bindCredentials({ token: TOKEN });
  const botId = bound.bots[0].botId;
  const rpc = createTelegramRpcHandler(controller);

  const saved = await rpc(TELEGRAM_ENDPOINTS.setProxy, {
    botId, proxy: 'socks5://bob:secret@127.0.0.1:1080',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.value.bots[0].proxy, 'socks5://***@127.0.0.1:1080');
  assert.equal(runtimeRecords.at(-1).config.proxy, 'socks5://bob:secret@127.0.0.1:1080');

  const invalid = await rpc(TELEGRAM_ENDPOINTS.setProxy, { botId, proxy: 'ftp://127.0.0.1:21' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'telegram-proxy-invalid');
  assert.match(invalid.error.message, /代理地址无效/);

  const cleared = await rpc(TELEGRAM_ENDPOINTS.setProxy, { botId, proxy: '' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.value.bots[0].proxy, '');
  assert.equal(runtimeRecords.at(-1).config.proxy, '');
  const reloaded = await new TelegramConfigStore(configPath).load();
  assert.equal(reloaded.get(botId).proxy, '');
});

test('TelegramRuntime and group lookup pass the saved proxy to their HTTP transport', async (t) => {
  const transportOptions = [];
  const transport = {
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      result: { id: -100123456, title: 'Some Channel', type: 'channel' },
    }), { headers: { 'content-type': 'application/json' } }),
    FormDataImpl: class FakeFormData {},
    destroy: async () => {},
  };
  const runtime = new TelegramRuntime({
    config: { botId: 'telegram_proxy_test', platformId: '123456789', proxy: 'http://127.0.0.1:7890' },
    token: TOKEN,
    harness: { ensureRunning: async () => true },
    state: { cursor: () => 0, setCursor: async () => {}, hasSeen: () => false, markSeen: async () => {}, sessionFor: () => null },
    createHttpTransport: (options) => { transportOptions.push(options); return transport; },
    createApi: () => ({ getMe: async () => { throw new Error('stop here'); } }),
  });
  await assert.rejects(runtime.start(), /stop here/);
  assert.deepEqual(transportOptions, [{ proxy: 'http://127.0.0.1:7890' }]);

  const { controller, configStore } = await controllerFixture(t, {
    createHttpTransport: (options) => { transportOptions.push(options); return transport; },
  });
  await controller.bindCredentials({ token: TOKEN, proxy: 'http://127.0.0.1:7890' });
  await controller.resolveGroupTrigger(configStore.list()[0].botId, '@some_channel');
  assert.equal(transportOptions.at(-1)?.proxy, 'http://127.0.0.1:7890');
});

test('the Telegram settings card and bind panel let the owner fill and save a proxy', async () => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    return { ok: true, value: {} };
  };
  const renderer = create(React.createElement(TelegramProxySettings, {
    account: { botId: 'telegram_1', proxy: 'http://user:***@127.0.0.1:7890' },
    busy: false,
    rpcCall,
    endpoints: { setProxy: TELEGRAM_ENDPOINTS.setProxy },
    onChanged: async () => {},
  }));
  const input = renderer.root.findByProps({ className: 'dim-accountSettingsProxy' });
  input.props.onChange({ target: { value: 'http://127.0.0.1:8080' } });
  renderer.root.findByProps({ children: '保存代理' }).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{
    endpoint: TELEGRAM_ENDPOINTS.setProxy,
    payload: { botId: 'telegram_1', proxy: 'http://127.0.0.1:8080' },
  }]);

  const bindCalls = [];
  const bind = create(React.createElement(TelegramCredentialPanel, {
    channel: 'Telegram',
    busy: false,
    error: null,
    onSubmit: async (values) => { bindCalls.push(values); },
    onCancel: () => {},
  }));
  const proxyInput = bind.root.findAllByType('input').find((node) => node.props.placeholder?.includes('socks5://'));
  proxyInput.props.onChange({ target: { value: 'socks5://127.0.0.1:1080' } });
  const tokenInput = bind.root.findAllByType('input').find((node) => node.props.type === 'password');
  tokenInput.props.onChange({ target: { value: TOKEN } });
  bind.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  assert.equal(bindCalls[0].proxy, 'socks5://127.0.0.1:1080');
  assert.equal(bindCalls[0].secret, TOKEN);
});
