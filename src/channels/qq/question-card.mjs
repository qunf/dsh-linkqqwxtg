import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { t } from '../shared/i18n.mjs';

/** QQ keyboards stay readable in a chat; beyond this, fall back to the numbered text. */
export const QQ_QUESTION_CARD_MAX_OPTIONS = 8;
/** QQ rejects a markdown body past this length; plain text takes over. */
export const QQ_QUESTION_CARD_MAX_CHARS = 2_400;

const MARKDOWN_SPECIALS = /[\\`*_{}\[\]()<>#|!]/gu;
const escapeMarkdown = (value) => value.replace(MARKDOWN_SPECIALS, '\\$&');
const clean = (value, limit = 22) => [...String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ')].slice(0, limit).join('');

/**
 * QQ posts a button's data as a chat message. Keep the Harness question id
 * private and bind each press to the presentation that produced it.
 */
export function parseQqQuestionReply(text) {
  const match = /^\/question ([a-f0-9]{24}) ([1-9]\d?)$/u.exec(text);
  return match ? { cardToken: match[1], number: Number(match[2]) } : null;
}

/** Single-select questions with short, non-empty labels can carry a keyboard. */
export function qqQuestionCardOptions(question, text = '') {
  if (!question || question.multiSelect === true) return null;
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length < 1 || options.length > QQ_QUESTION_CARD_MAX_OPTIONS) return null;
  if (!options.every((option) => typeof option?.label === 'string' && option.label.trim())) return null;
  if (escapeMarkdown(text).length > QQ_QUESTION_CARD_MAX_CHARS) return null;
  return options;
}

export function qqQuestionKeyboard(token, options) {
  const buttons = options.map((option, index) => ({
    id: `question_${index + 1}`,
    render_data: { label: `${index + 1}. ${clean(option.label, 22)}`, visited_label: t('已选择'), style: 0 },
    action: {
      type: 2,
      permission: { type: 2 },
      data: `/question ${token} ${index + 1}`,
      enter: true,
      unsupport_tips: t('请回复选项序号，或直接输入你的答案。'),
    },
  }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push({ buttons: buttons.slice(i, i + 2) });
  return { content: { rows } };
}

/** Render a question as markdown with its keyboard, reusing the reply's msg_seq. */
export function sendQqQuestionCard(bot, target, text, keyboard, msgSeq) {
  return bot.send({
    target,
    msgType: 2,
    markdown: { content: escapeMarkdown(text) },
    keyboard,
    ...(target?.msgId || target?.eventId ? { extra: { msg_seq: msgSeq } } : {}),
  });
}

/** Only a definite provider rejection allows a duplicate-free plain-text retry. */
export function isQqCardRejection(error) {
  return error instanceof ApiError
    && error.httpStatus >= 400
    && error.httpStatus < 500
    && error.httpStatus !== 429;
}
