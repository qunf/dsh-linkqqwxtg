import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '@tencent-connect/qqbot-nodejs';

import { QqHarnessBridge } from '../../../src/channels/qq/qq-bridge.mjs';
import {
  QQ_QUESTION_CARD_MAX_CHARS,
  QQ_QUESTION_CARD_MAX_OPTIONS,
  isQqCardRejection,
  parseQqQuestionReply,
  qqQuestionCardOptions,
  qqQuestionKeyboard,
  sendQqQuestionCard,
} from '../../../src/channels/qq/question-card.mjs';
import { createAccessPolicy, createAccessPolicyScope } from '../../../src/channels/shared/access-policy.mjs';
import { keepEventLoopAlive } from '../../helpers/loop-keeper.mjs';

keepEventLoopAlive();

function deferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => { resolve = promiseResolve; });
  return { promise, resolve };
}

function stateFixture(initialSessions = []) {
  const sessions = new Map(initialSessions);
  const seen = new Set();
  let toolProgressNotices = false;
  return {
    state: {
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => seen.add(id),
      sessionFor: (key) => sessions.get(key) ?? null,
      setSession: async (key, sessionId) => sessions.set(key, sessionId),
      clearSession: async (key) => sessions.delete(key),
      includesToolProgressNotices: () => toolProgressNotices,
      setToolProgressNotices: async (include) => { toolProgressNotices = include === true; },
    },
  };
}

function inbound(overrides = {}) {
  return {
    kind: 'c2c',
    rawEventType: 'C2C_MESSAGE_CREATE',
    senderId: 'owner-openid',
    content: '开始',
    messageId: 'msg-start',
    replyTarget: { scope: 'c2c', targetId: 'owner-openid', msgId: 'msg-start' },
    ...overrides,
  };
}

async function eventually(predicate, messageText = 'condition was not met') {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(messageText);
}

async function interactionFixture(t, {
  questions,
  group = false,
  send,
  accessPolicy,
  startSender = 'owner-openid',
  state = stateFixture(group ? [['group:team', 'session-q']] : [['c2c:owner-openid', 'session-q']]).state,
} = {}) {
  const prompts = [];
  const answers = [];
  const cards = [];
  const texts = [];
  const opened = deferred();
  const finished = deferred();
  const bridge = new QqHarnessBridge({
    ownerUserOpenid: 'owner-openid',
    state,
    accessPolicy,
    bot: {
      send: async (payload) => {
        cards.push(payload);
        return send ? send(payload, cards.length) : { id: `card-${cards.length}` };
      },
      sendText: async (_target, text) => {
        texts.push(text);
        return { id: `text-${texts.length}` };
      },
    },
    harness: {
      sessionExists: async () => true,
      ask: async (_sessionId, _prompt, options) => {
        opened.resolve(options);
        await finished.promise;
        return '完成';
      },
    },
  });
  const start = inbound(group ? {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    groupOpenid: 'team',
    senderId: startSender,
    mentions: [{ is_you: true, id: 'self' }],
    replyTarget: { scope: 'group', targetId: 'team', msgId: 'msg-start' },
  } : {});
  const turn = bridge.accept(start);
  const options = await opened.promise;
  await options.onInteraction({
    kind: 'question',
    interactionId: 'question-1',
    rpcId: 'question-1',
    sessionId: 'session-q',
    payload: { questions },
    respond: async (response) => { answers.push(response); return { accepted: true }; },
  });
  await eventually(() => cards.length + texts.length > 0, 'question was not presented');
  t.after(async () => { finished.resolve(); await turn; });
  const post = (messageId, content, overrides = {}) => bridge.accept(inbound({
    messageId,
    content,
    ...(group ? {
      kind: 'group',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      groupOpenid: 'team',
      mentions: [],
      replyTarget: { scope: 'group', targetId: 'team', msgId: messageId },
    } : {
      replyTarget: { scope: 'c2c', targetId: 'owner-openid', msgId: messageId },
    }),
    ...overrides,
  }));
  return { bridge, cards, texts, answers, prompts, post, options };
}

test('QQ question card parser and renderer bind short single-select options to a live token', () => {
  assert.deepEqual(parseQqQuestionReply('/question 0123456789abcdef01234567 3'), {
    cardToken: '0123456789abcdef01234567',
    number: 3,
  });
  assert.equal(parseQqQuestionReply('/question 0123456789abcdef01234567 0'), null);
  assert.equal(parseQqQuestionReply('/question 0123456789abcdef0123456 1'), null);
  assert.equal(parseQqQuestionReply('/question 0123456789abcdef01234567 1 extra'), null);

  const question = (count) => ({
    id: 'choice',
    question: '请选择环境',
    options: Array.from({ length: count }, (_, index) => ({ label: `环境 ${index + 1}` })),
  });
  assert.equal(qqQuestionCardOptions(question(QQ_QUESTION_CARD_MAX_OPTIONS))?.length, QQ_QUESTION_CARD_MAX_OPTIONS);
  assert.equal(qqQuestionCardOptions(question(QQ_QUESTION_CARD_MAX_OPTIONS + 1)), null);
  assert.equal(qqQuestionCardOptions({ ...question(2), multiSelect: true }), null);
  assert.equal(qqQuestionCardOptions({ ...question(2), options: [{ label: '  ' }] }), null);
  assert.equal(qqQuestionCardOptions(question(2), 'a'.repeat(QQ_QUESTION_CARD_MAX_CHARS + 1)), null);

  const keyboard = qqQuestionKeyboard('0123456789abcdef01234567', question(3).options);
  assert.equal(keyboard.content.rows.length, 2);
  assert.deepEqual(keyboard.content.rows[0].buttons.map((button) => button.render_data.label), [
    '1. 环境 1', '2. 环境 2',
  ]);
  assert.equal(keyboard.content.rows[0].buttons[0].action.data, '/question 0123456789abcdef01234567 1');
  assert.equal(keyboard.content.rows[0].buttons[0].action.enter, true);
  assert.equal(keyboard.content.rows[0].buttons[0].action.permission.type, 2);

  const target = { scope: 'c2c', targetId: 'owner-openid', msgId: 'anchor-1' };
  const bot = { send: (request) => request };
  const sent = sendQqQuestionCard(bot, target, '**请选择**', keyboard, 42);
  assert.equal(sent.msgType, 2);
  assert.equal(sent.markdown.content, '\\*\\*请选择\\*\\*');
  assert.deepEqual(sent.extra, { msg_seq: 42 });
  assert.equal(sent.keyboard, keyboard);

  assert.equal(isQqCardRejection(new ApiError('bad', 400, '/messages', 40_034_090)), true);
  assert.equal(isQqCardRejection(new ApiError('busy', 429, '/messages', 12345)), false);
  assert.equal(isQqCardRejection(new ApiError('busy', 503, '/messages', 12345)), false);
  assert.equal(isQqCardRejection(new Error('timeout')), false);
});

test('QQ single-select question sends a markdown keyboard and accepts its button', async (t) => {
  const f = await interactionFixture(t, {
    questions: [{ id: 'choice', question: '请选择环境', options: [{ label: '测试环境' }, { label: '生产环境' }] }],
  });
  const card = f.cards[0];
  assert.equal(card.msgType, 2);
  assert.match(card.markdown.content, /请点击下方按钮选择/);
  assert.ok(Number.isInteger(card.extra?.msg_seq));
  const buttons = card.keyboard.content.rows.flatMap((row) => row.buttons);
  assert.equal(buttons.length, 2);
  await f.post('click-1', buttons[1].action.data);
  await eventually(() => f.answers.length === 1);
  assert.deepEqual(f.answers[0].value.answer.answers, [{ id: 'choice', selected: ['生产环境'] }]);
  // The resolved interaction consumes a repeated button press.
  await f.post('click-2', buttons[0].action.data);
  assert.equal(f.answers.length, 1);
});

test('QQ group question button works without @ for its actor and token only', async (t) => {
  const f = await interactionFixture(t, {
    group: true,
    questions: [{ id: 'choice', question: '请选择环境', options: [{ label: '测试环境' }, { label: '生产环境' }] }],
  });
  const card = f.cards[0];
  const action = card.keyboard.content.rows[0].buttons[0].action.data;
  await f.post('other-actor', action, { senderId: 'another-user' });
  assert.equal(f.answers.length, 0);
  assert.match(f.texts.at(-1), /选项按钮已失效/);
  await f.post('stale-token', action.replace(/\/question [a-f0-9]{24}/u, `/question ${'0'.repeat(24)}`));
  assert.equal(f.answers.length, 0);
  await f.post('valid', action);
  await eventually(() => f.answers.length === 1);
  assert.deepEqual(f.answers[0].value.answer.answers, [{ id: 'choice', selected: ['测试环境'] }]);
});

test('QQ access policy still evaluates unaddressed question button presses', async (t) => {
  const open = createAccessPolicyScope({
    mode: 'open',
    open: {
      defaultCanExecuteCommands: true,
      commandPermissionOverrides: [{ id: 'blocked-user', canExecuteCommands: false }],
    },
    allowlist: { users: [] },
  });
  const accessPolicy = {
    getSettings: () => createAccessPolicy({ direct: open, group: open }),
    isPrivileged: (senderIds) => (Array.isArray(senderIds) ? senderIds : [senderIds]).includes('owner-openid'),
  };
  const f = await interactionFixture(t, {
    group: true,
    accessPolicy,
    startSender: 'member-user',
    questions: [{ id: 'choice', question: '请选择环境', options: [{ label: '测试环境' }] }],
  });
  const action = f.cards[0].keyboard.content.rows[0].buttons[0].action.data;
  await f.post('blocked', action, { senderId: 'blocked-user' });
  await eventually(() => f.texts.length > 0);
  assert.equal(f.answers.length, 0);
  assert.match(f.texts.at(-1), /没有执行命令的权限/);
  await f.post('allowed', action, { senderId: 'member-user' });
  await eventually(() => f.answers.length === 1);
  assert.deepEqual(f.answers[0].value.answer.answers, [{ id: 'choice', selected: ['测试环境'] }]);
});

test('QQ falls back to numbered text for multi-select, wide and oversized questions', async (t) => {
  const multi = await interactionFixture(t, {
    questions: [{ id: 'choice', question: '请选择环境', multiSelect: true,
      options: [{ label: '测试环境' }, { label: '生产环境' }] }],
  });
  assert.equal(multi.cards.filter((card) => card.keyboard).length, 0);
  assert.match(multi.cards[0].content, /多选用逗号分隔/);
  await multi.post('text-1', '1, 2');
  await eventually(() => multi.answers.length === 1);
  assert.deepEqual(multi.answers[0].value.answer.answers, [
    { id: 'choice', selected: ['测试环境', '生产环境'] },
  ]);

  const wide = await interactionFixture(t, {
    questions: [{ id: 'choice', question: '请选择环境',
      options: Array.from({ length: 9 }, (_, index) => ({ label: `选项 ${index + 1}` })) }],
  });
  assert.equal(wide.cards.filter((card) => card.keyboard).length, 0);
  assert.match(wide.cards[0].content, /9\. 选项 9/);
});

test('QQ card rejection falls back once to anchored plain text, 5xx still retries', async (t) => {
  const f = await interactionFixture(t, {
    send: (payload, index) => {
      if (payload.msgType === 2) throw new ApiError('unsupported', 400, '/messages', 40_034_090);
      return { id: `plain-${index}` };
    },
    questions: [{ id: 'choice', question: '请选择环境', options: [{ label: '测试环境' }] }],
  });
  assert.equal(f.cards.length, 2);
  assert.equal(f.cards[0].msgType, 2);
  assert.equal(f.cards[1].msgType, 0);
  assert.match(f.cards[1].content, /请回复一个选项序号或文字/);
  assert.equal(f.cards[1].extra.msg_seq, f.cards[0].extra.msg_seq);
  await f.post('text-1', '1');
  await eventually(() => f.answers.length === 1);
  assert.deepEqual(f.answers[0].value.answer.answers, [{ id: 'choice', selected: ['测试环境'] }]);
});

test('QQ menu button click in a group works without @ for its live token and actor', async (t) => {
  const fixture = stateFixture([['group:team', 'session-menu']]);
  const cards = [];
  const texts = [];
  const bridge = new QqHarnessBridge({
    ownerUserOpenid: 'owner-openid',
    state: fixture.state,
    bot: {
      send: async (payload) => { cards.push(payload); return { id: `card-${cards.length}` }; },
      sendText: async (_target, text) => { texts.push(text); return { id: `text-${texts.length}` }; },
    },
    harness: {
      sessionExists: async () => true,
      ask: async () => '完成',
    },
  });
  const post = (messageId, content, overrides = {}) => bridge.accept(inbound({
    messageId, content,
    kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', groupOpenid: 'team', mentions: [],
    replyTarget: { scope: 'group', targetId: 'team', msgId: messageId },
    ...overrides,
  }));
  await post('at-menu', '/m', { rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    mentions: [{ is_you: true, id: 'self' }] });
  await eventually(() => cards.length > 0);
  const menuCard = cards.find((card) => card.keyboard);
  assert.ok(menuCard, 'menu keyboard was sent');
  const button = menuCard.keyboard.content.rows.flatMap((row) => row.buttons)
    .find((entry) => entry.render_data.label.includes('进度通知'));
  assert.ok(button, 'menu keyboard contains a pick button');
  await post('other-actor', button.action.data, { senderId: 'another-user' });
  assert.equal(texts.length, 0, 'another actor cannot use the menu token');
  await post('stale', button.action.data.replace(/[a-f0-9]{24}/u, '0'.repeat(24)));
  assert.equal(texts.length, 0, 'an expired menu token is ignored');
  await post('valid', button.action.data);
  await eventually(() => texts.some((text) => text.includes('进度通知已开启')));
  assert.equal(fixture.state.includesToolProgressNotices(), true);
});
