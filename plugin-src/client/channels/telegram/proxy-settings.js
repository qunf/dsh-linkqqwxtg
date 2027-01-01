import * as React from 'react';

import { CredentialBindingPanel } from '../../credential-binding.js';
import { h, localizeTemplate } from '../../i18n.js';

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks:']);
const PROXY_INVALID_MESSAGE = '代理地址无效，请填写 http://、https:// 或 socks5:// 开头的完整地址（可含用户名与密码）。';

/** Browser-side mirror of normalizeTelegramProxy (no Node/undici dependency). */
export function normalizeClientProxy(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError(PROXY_INVALID_MESSAGE);
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > 1_024) throw new TypeError(PROXY_INVALID_MESSAGE);
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new TypeError(PROXY_INVALID_MESSAGE);
  }
  if (!PROXY_PROTOCOLS.has(url.protocol) || !url.hostname
    || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new TypeError(PROXY_INVALID_MESSAGE);
  }
  return url.href.replace(/\/$/, '');
}

/** Bind-time panel: proxy can be supplied before the first getMe verification. */
export function TelegramCredentialPanel({ channel, busy, error, onSubmit, onCancel }) {
  const [proxy, setProxy] = React.useState('');
  const [proxyError, setProxyError] = React.useState(null);

  const submit = (values) => {
    try {
      const normalized = normalizeClientProxy(proxy);
      setProxyError(null);
      void onSubmit?.({ ...values, proxy: normalized });
    } catch (validationError) {
      setProxyError(validationError.message);
    }
  };

  return h(CredentialBindingPanel, {
    channel,
    secretLabel: 'Bot Token',
    secretPlaceholder: '填写 @BotFather 生成的 Bot Token',
    busy,
    error,
    onSubmit: submit,
    onCancel,
    extraField: h('label', { className: 'dim-credentialField' },
      h('span', null, '代理（可选）'),
      h('input', {
        type: 'text',
        value: proxy,
        onChange: (event) => { setProxy(event.target.value); setProxyError(null); },
        placeholder: 'http://127.0.0.1:7890（支持 socks5:// 与用户名密码）',
        maxLength: 1_024,
        autoCapitalize: 'none',
        autoCorrect: 'off',
        spellCheck: false,
        autoComplete: 'off',
        disabled: busy,
      }),
      h('span', { className: 'dim-accountSettingsHelp' },
        '无法直连 Telegram Bot API 时填写；留空则使用进程环境变量代理。'),
      proxyError ? h('p', { className: 'dim-credentialError', role: 'alert' }, proxyError) : null),
  });
}

/** Saved-bot panel: change or clear the per-bot outbound proxy without restarting DSH. */
export function TelegramProxySettings({ account, busy, rpcCall, endpoints, onChanged }) {
  const saved = typeof account.proxy === 'string' ? account.proxy : '';
  const [value, setValue] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);

  const save = async (raw) => {
    if (typeof rpcCall !== 'function' || !endpoints?.setProxy) return;
    let proxy;
    try {
      proxy = normalizeClientProxy(raw);
    } catch (validationError) {
      setError(validationError.message);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await rpcCall(endpoints.setProxy, { botId: account.botId, proxy });
      if (response && response.ok === false) {
        throw new Error(response.error?.message ?? '请求失败');
      }
      setValue('');
      await onChanged?.({ silent: true });
      setNotice(proxy ? '代理已保存，机器人已重新连接。' : '已清除代理设置。');
    } catch (saveError) {
      setError(saveError?.message ?? '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return h('div', { className: 'dim-accountSettings' },
    h('h4', { className: 'dim-accountSettingsTitle' }, '代理设置'),
    h('div', { className: 'dim-accountSettingsRow' },
      h('span', { className: 'dim-accountSettingsText' },
        h('span', { className: 'dim-accountSettingsLabel' }, '出站代理'),
        h('span', { className: 'dim-accountSettingsHelp' }, saved
          ? localizeTemplate('当前代理：{proxy}（凭据已隐藏）', { proxy: saved })
          : '未设置专属代理；留空则使用进程环境变量代理（NODE_USE_ENV_PROXY / HTTPS_PROXY）')),
      h('input', {
        type: 'text',
        className: 'dim-accountSettingsProxy',
        value,
        onChange: (event) => { setValue(event.target.value); setError(null); setNotice(null); },
        onKeyDown: (event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          void save(value);
        },
        placeholder: 'http://user:pass@127.0.0.1:7890',
        maxLength: 1_024,
        autoCapitalize: 'none',
        autoCorrect: 'off',
        spellCheck: false,
        autoComplete: 'off',
        disabled: Boolean(busy) || saving,
      })),
    h('div', { className: 'dim-accountSettingsActions' },
      h('button', {
        type: 'button',
        className: 'ddt-button',
        disabled: Boolean(busy) || saving,
        onClick: () => void save(value),
      }, saving ? '正在保存…' : '保存代理'),
      h('button', {
        type: 'button',
        className: 'ddt-button',
        disabled: Boolean(busy) || saving || (!saved && !value.trim()),
        onClick: () => void save(''),
      }, '清除代理')),
    h('span', { className: 'dim-accountSettingsHelp' },
      '支持 HTTP / HTTPS / SOCKS5 代理；Bot API 地址保持 https://api.telegram.org，代理看不到 Bot Token。'),
    error ? h('p', { className: 'dim-accountSettingsError', role: 'alert' }, error) : null,
    notice ? h('p', { className: 'dim-accountSettingsHelp' }, notice) : null);
}
