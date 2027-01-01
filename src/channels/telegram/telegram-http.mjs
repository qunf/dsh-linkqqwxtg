import {
  EnvHttpProxyAgent,
  FormData as UndiciFormData,
  ProxyAgent,
  fetch as undiciFetch,
} from 'undici';

const TELEGRAM_CONNECTIONS = 4;
const TELEGRAM_PROXY_MAX_LENGTH = 1024;
const TELEGRAM_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks:']);

/**
 * Validate a per-bot proxy URL. Empty means "fall back to the process env proxy".
 * Undici's ProxyAgent accepts http/https CONNECT proxies and SOCKS5 proxies,
 * including percent-encoded credentials in the URL userinfo.
 */
export function normalizeTelegramProxy(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError('Telegram proxy must be a URL string');
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > TELEGRAM_PROXY_MAX_LENGTH) {
    throw new TypeError('Telegram proxy URL is too long');
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new TypeError('Invalid Telegram proxy URL');
  }
  // Non-special schemes such as socks5: have an empty pathname, while http(s):
  // normalise to '/'.
  if (!TELEGRAM_PROXY_PROTOCOLS.has(url.protocol) || !url.hostname
    || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new TypeError('Telegram proxy must be an http://, https://, or socks5:// URL with a host');
  }
  return url.href.replace(/\/$/, '');
}

/** Never echo proxy credentials back to the settings UI. */
export function maskTelegramProxy(value) {
  const normalized = normalizeTelegramProxy(value);
  if (!normalized) return '';
  const url = new URL(normalized);
  if (url.username || url.password) {
    url.username = '***';
    url.password = '';
  }
  return url.href.replace(/\/$/, '');
}

export function createTelegramHttpTransport(options = {}) {
  const proxy = typeof options === 'string'
    ? options
    : options?.proxy;
  const normalizedProxy = normalizeTelegramProxy(proxy);
  // A saved proxy overrides NO_PROXY/HTTPS_PROXY from the environment; without
  // one the private dispatcher still honours the process-level proxy env vars.
  const dispatcher = normalizedProxy
    ? new ProxyAgent({ uri: normalizedProxy, connections: TELEGRAM_CONNECTIONS })
    : new EnvHttpProxyAgent({ connections: TELEGRAM_CONNECTIONS });
  let destroyed = false;
  return {
    fetchImpl: (url, options = {}) => undiciFetch(url, { ...options, dispatcher }),
    FormDataImpl: UndiciFormData,
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await dispatcher.destroy();
    },
  };
}
