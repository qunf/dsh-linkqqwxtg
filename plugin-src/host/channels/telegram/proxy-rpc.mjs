/**
 * Management RPC for Telegram's per-bot outbound proxy.
 *
 * Telegram-only, so it is layered on top of TOKEN_BOT_ENDPOINTS instead of
 * widening the shared token-bot RPC surface for every channel.
 */
import { normalizeTelegramProxy } from '../../../../src/channels/telegram/telegram-http.mjs';

export const TELEGRAM_PROXY_ENDPOINTS = Object.freeze({
  setProxy: 'bot.proxy.set',
});

const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PROXY_LENGTH = 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validPayload(payload) {
  return isRecord(payload)
    && Object.keys(payload).every((key) => key === 'botId' || key === 'proxy')
    && typeof payload.botId === 'string' && BOT_ID.test(payload.botId)
    && typeof payload.proxy === 'string' && payload.proxy.length <= MAX_PROXY_LENGTH;
}

function operationError(error) {
  if (error?.code === 'telegram-proxy-invalid') {
    return { code: 'telegram-proxy-invalid', message: error.message };
  }
  if (['telegram-transport-error', 'telegram-timeout', 'telegram-response-invalid'].includes(error?.code)) {
    return {
      code: 'telegram-network-error',
      message: '代理已保存，但通过代理访问 Telegram Bot API 失败，请检查代理地址、端口和认证信息。',
    };
  }
  return {
    code: 'telegram-proxy-failed',
    message: '代理设置保存失败，请稍后重试。',
  };
}

/** Returns null for any other endpoint so the caller can fall through. */
export function createTelegramProxyRpcHandler(controller) {
  return async (endpoint, payload, signal) => {
    if (endpoint !== TELEGRAM_PROXY_ENDPOINTS.setProxy) return null;
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } };
    }
    if (!validPayload(payload)) {
      return { ok: false, error: { code: 'bad-request', message: '请提交有效的机器人 ID 与代理地址。' } };
    }
    let proxy;
    try {
      proxy = normalizeTelegramProxy(payload.proxy);
    } catch {
      return {
        ok: false,
        error: {
          code: 'telegram-proxy-invalid',
          message: '代理地址无效，请填写 http://、https:// 或 socks5:// 开头的完整地址（可含用户名与密码）。',
        },
      };
    }
    try {
      if (typeof controller.setProxy !== 'function') {
        throw new Error('Telegram proxy settings are unavailable.');
      }
      return { ok: true, value: await controller.setProxy(payload.botId, proxy) };
    } catch (error) {
      return { ok: false, error: operationError(error) };
    }
  };
}
