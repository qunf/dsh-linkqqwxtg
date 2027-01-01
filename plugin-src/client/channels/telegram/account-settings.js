import * as React from 'react';

import { h } from '../../i18n.js';
import { TelegramProxySettings } from './proxy-settings.js';
import { ThinkingTracesSettings } from './thinking-traces.js';

export function TelegramAccountSettings(props) {
  return h(React.Fragment, null,
    h(ThinkingTracesSettings, props),
    h(TelegramProxySettings, props));
}
