// Port of upstream/Tests/QQEngineTests/QQAgentTests.swift: a scripted model (fetch session) and the in-process
// OneBot fixture in "group" shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import {OneBotFixture, ModelScript, tempDirectory, removeDirectory, wait, pause, call, results, opening} from './engine-fixtures.mjs';
import {QQEngine} from '../engine/QQEngine.mjs';
import {DeepSeekClient} from '../engine/Services.mjs';
import {QQPolicy} from '../engine/core/QQPolicy.mjs';
import {QQVoice} from '../engine/QQVoice.mjs';

async function rig(script) {
  const directory = tempDirectory();
  const fixture = await new OneBotFixture({shape: 'group'}).start();
  const model = new ModelScript(script);
  const engine = new QQEngine({allowAuthenticationUI: false, storageDirectory: directory, modelClient: new DeepSeekClient({session: model.session})});
  engine.config.endpoint = fixture.endpoint; engine.config.expectedSelfID = '12345';
  engine.config.effectiveVisionEnabled = false; engine.config.effectivePersona.stickersEnabled = false;
  engine.config.ai.cooldownSeconds = 1; engine.config.ai.effectiveSendLimits.globalIntervalSeconds = 1;
  engine.agentQuietSeconds = 0.4; engine.agentCollectSeconds = 2;
  assert.ok(engine.useTemporaryCredentials('synthetic-test-token', 'synthetic-key'));
  await engine.connect(); assert.ok(engine.connected, engine.error ?? engine.status);
  return {directory, fixture, model, engine,
    stop: async () => { engine.pause(); engine.disconnect(); await fixture.stop(); removeDirectory(directory); }};
}
const group = (id, sender, text) => ({post_type: 'message', self_id: 12345, user_id: sender, sender: {user_id: sender, card: `群友${sender}`}, message_type: 'group',
  sub_type: 'normal', group_id: 99999, message_id: id, message: [{type: 'text', data: {text}}]});
const friend = (id, text) => ({post_type: 'message', self_id: 12345, user_id: 54321, sender: {user_id: 54321}, message_type: 'private',
  sub_type: 'friend', message_id: id, message: [{type: 'text', data: {text}}]});
const directed = model => model.calls.filter(item => item.purpose === 'director');

for (const kind of ['text', 'partial text', 'QQ voice', 'forward']) {
  test(`a successful ${kind} send prevents a silence nudge when daily usage rolls over`, async t => {
    if (kind === 'QQ voice') t.mock.method(QQVoice, 'availability', async () => ({openAI: false, qqCharacter: 'synthetic-voice'}));
    const r = await rig((purpose, messages) => {
      if (purpose !== 'director') return {content: '不用'};
      if (results(messages).length) return {content: '发送完毕'};
      // 2026-12-08: "reproduce the error before fixing it"; the next reservation resets yesterday's totals.
      r.engine.sends.rollover(new Date(2001, 0, 1));
      r.engine.sends.confirmed = 7;
      if (kind === 'QQ voice') return call('send_voice', {text: '已经收到你的消息'});
      if (kind === 'forward') return call('send_forward', {messages: [{text: '已经收到你的消息'}]});
      return call('send_message', {text: kind === 'partial text' ? '第一段\n\n第二段' : '已经收到你的消息'});
    });
    const request = r.fixture.request.bind(r.fixture);
    let sends = 0;
    r.fixture.request = value => {
      if (value.action === 'send_group_msg' && ++sends === 2 && kind === 'partial text') return r.fixture.failed(value, 'synthetic send failure');
      if (value.action === 'send_group_ai_record') { r.fixture.payloads.push(value.params); return r.fixture.ok(value, {}); }
      return request(value);
    };
    try {
      r.engine.add(r.engine.contacts.find(contact => contact.number === '99999'));
      r.engine.config.targets[0].enabled = true;
      r.engine.start();
      const message = group(83, 54321, '请回复我');
      message.message.unshift({type: 'at', data: {qq: '12345'}});
      r.fixture.inject([message]);
      assert.ok(await wait(() => r.engine.agentTurns.at(-1)?.note.includes('发送完毕'), 12));
      assert.equal(r.engine.sends.confirmed, 1);
      assert.equal(directed(r.model).some(item => item.input.includes('这一轮还一句话都没发')), false);
      assert.ok(r.engine.agentTurns.at(-1).firstSendSeconds >= 0);
      if (kind === 'partial text') assert.match(r.engine.agentTurns.at(-1).errands[0].result, /消息编号：99/);
    } finally { await r.stop(); }
  });
}

test('another chat sending during a reaction does not hide this turn\'s silence', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    return results(messages).length ? {content: '贴完了'} : call('react', {message: '84', emoji: '赞'});
  });
  const request = r.fixture.request.bind(r.fixture);
  r.fixture.request = value => {
    if (value.action === 'set_msg_emoji_like') {
      const ticket = r.engine.sends.reserve('another-chat', {globalIntervalSeconds: 0}, 0);
      r.engine.sends.finish(ticket, true);
    }
    return request(value);
  };
  try {
    r.engine.add(r.engine.contacts.find(contact => contact.number === '99999'));
    r.engine.config.targets[0].enabled = true;
    r.engine.start();
    const message = group(84, 54321, '请回复我');
    message.message.unshift({type: 'at', data: {qq: '12345'}});
    r.fixture.inject([message]);
    assert.ok(await wait(() => r.engine.agentTurns.at(-1)?.note === '贴完了'));
    assert.equal(r.fixture.reactions.length, 1);
    assert.equal(r.fixture.payloads.length, 0);
    assert.ok(directed(r.model).some(item => item.input.includes('这一轮还一句话都没发')));
    assert.equal(r.engine.agentTurns.at(-1).firstSendSeconds, undefined);
  } finally { await r.stop(); }
});

for (const rejectSecond of [false, true]) {
  test(`sent message IDs remain usable by react after ${rejectSecond ? 'a partial send' : 'a split send'}`, async () => {
    const ids = ['-900101', '-900102'];
    const r = await rig((purpose, messages) => {
      if (purpose !== 'director') return {content: '不用'};
      const seen = results(messages);
      if (!seen.length) return call('send_message', {text: '第一段\n\n第二段'});
      const received = seen[0].match(/消息编号：([^\n]+)/)?.[1].split('、') ?? ids;
      if (seen.length <= received.length) return call('react', {message: received[seen.length - 1], emoji: '赞'});
      return {content: '编号验证完毕'};
    });
    const request = r.fixture.request.bind(r.fixture);
    let sends = 0;
    r.fixture.request = value => {
      if (value.action !== 'send_group_msg') return request(value);
      const id = ids[sends++];
      if (rejectSecond && sends === 2) return r.fixture.failed(value, 'synthetic send failure');
      r.fixture.payloads.push(value.params);
      r.fixture.ok(value, {message_id: Number(id)});
    };
    try {
      r.engine.add(r.engine.contacts.find(contact => contact.number === '99999'));
      r.engine.config.targets[0].enabled = true;
      r.engine.start();
      r.fixture.inject([group(81, 54321, '分段发完给自己贴表情')]);
      assert.ok(await wait(() => r.engine.agentTurns.at(-1)?.note === '编号验证完毕', 12));
      const expected = rejectSecond ? ids.slice(0, 1) : ids;
      assert.deepEqual(r.fixture.reactions.map(item => item.message_id), expected);
      const receipt = r.engine.agentTurns[0].errands[0].result;
      assert.ok(receipt.includes('消息编号：' + expected.join('、')), receipt);
      if (rejectSecond) assert.ok(!receipt.includes(ids[1]), receipt);
    } finally { await r.stop(); }
  });
}

test('react accepts self and peer message IDs returned by read_qq_history', async () => {
  const ids = ['-900201', '-900202'];
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const seen = results(messages);
    if (!seen.length) return call('read_qq_history', {count: 5});
    const received = [...seen[0].matchAll(/^\[[^\]]*\] (-?\d+) /gm)].map(match => match[1]);
    if (seen.length <= received.length) return call('react', {message: received[seen.length - 1], emoji: '赞'});
    return {content: '历史编号验证完毕'};
  });
  const request = r.fixture.request.bind(r.fixture);
  r.fixture.request = value => {
    if (value.action !== 'get_group_msg_history') return request(value);
    r.fixture.ok(value, {messages: ids.map((id, index) => group(Number(id), index ? 54321 : 12345, '历史消息'))});
  };
  try {
    r.engine.add(r.engine.contacts.find(contact => contact.number === '99999'));
    r.engine.config.targets[0].enabled = true;
    r.engine.start();
    r.fixture.inject([group(82, 54321, '读历史再贴表情')]);
    assert.ok(await wait(() => r.engine.agentTurns.at(-1)?.note === '历史编号验证完毕'));
    assert.deepEqual(r.fixture.reactions.map(item => item.message_id), ids);
    assert.ok(r.engine.agentTurns[0].errands.slice(1).every(item => item.result.includes('贴了')));
  } finally { await r.stop(); }
});

test('aMissingReactionMessageKeepsItsReasonAndDoesNotDisableTheEmoji', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const message = opening(messages).includes('这一批新消息（从旧到新）：72') ? '72' : '71';
    switch (results(messages).length) {
      case 0: return call('react', {message, emoji: '笑哭'});
      case 1: return call('react', {message, emoji: 'doge'});
      default: return {content: message === '71' ? '第一轮结束' : '第二轮结束'};
    }
  });
  const attempts = [];
  const request = r.fixture.request.bind(r.fixture);
  r.fixture.request = value => {
    if (value.action === 'set_msg_emoji_like') {
      attempts.push(value.params);
      // 2026-11-03: "Find the root cause"; QQ can lose a recalled message after the model has read it.
      if (value.params.message_id === '71') {
        r.fixture.send({status: 'failed', retcode: 1200, data: null, echo: value.echo,
          wording: 'OIDB error 65018 on 0x9082_1: 群消息不存在'});
        return;
      }
    }
    request(value);
  };
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const message = group(71, 54321, '这张图真好笑');
    message.message.push({type: 'face', data: {id: '182'}}, {type: 'image', data: {file: 'synthetic.png'}});
    r.fixture.inject([message]);
    assert.ok(await wait(() => engine.agentTurns.at(-1)?.note === '第一轮结束'));
    const failed = engine.agentTurns[0];
    assert.equal(engine.reactionsSent, 0);
    assert.deepEqual(failed.sent, []);
    r.fixture.inject([group(72, 54321, '这条消息还在')]);
    assert.ok(await wait(() => engine.agentTurns.at(-1)?.note === '第二轮结束'));
    for (const errand of failed.errands) {
      assert.match(errand.result, /65018.*群消息不存在/);
      assert.match(errand.result, /71/);
    }
    assert.deepEqual(attempts, ['71', '72'].flatMap(message_id => ['182', '179'].map(emoji_id => ({message_id, emoji_id, set: true}))));
    assert.equal(engine.reactionsSent, 2);
    assert.equal(r.fixture.reactions.length, 2);
    assert.ok(engine.agentTurns.at(-1).errands.every(errand => errand.result.includes('贴了')));
  } finally { await r.stop(); }
});

/// Agent mode is a loop: the director acts through tools, each done at once and reported back, and decides the
/// next step from what happened. A batch goes to it once; when it stays quiet nothing is sent and it says why.
test('theAgentActsStepByStepAndSeesWhatHappened', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    if (!opening(messages).includes('这一批新消息（从旧到新）：1、2')) return {content: '他们在互相聊'};
    switch (results(messages).length) {
      case 0: return call('send_message', {text: '第一句', quote: '2'});
      case 1: return call('send_message', {text: '第二句'});
      case 2: return call('react', {message: '1', emoji: '76'});
      default: return {content: '接住两个人'};
    }
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.saveAgentLevels({'group:99999': 'full', 'group:12121': 'basic'}); // full is the default; a chat not on the list is dropped
    assert.equal(Object.keys(engine.config.agentLevels).length, 0);
    engine.start();
    // Neither message mentions the bot; in agent mode that is the director's call, not the program's.
    r.fixture.inject([group(1, 54321, '今天食堂的红烧肉绝了'), group(2, 54322, '真的假的，明天去试试')]);
    await wait(() => engine.agentTurns[0]?.note === '接住两个人');
    assert.deepEqual(r.fixture.segments(), [['reply:2', 'text:第一句'], ['text:第二句']]);
    const calls = directed(r.model);
    assert.ok(calls[0]?.input.includes('这一批新消息（从旧到新）：1、2'));
    assert.ok(calls[0]?.input.includes('完全权限')); // the default level
    // Each step saw the result of the one before.
    assert.ok(calls.length === 4 && calls[1].input.includes('说「第一句」') && calls[3].input.includes('贴了'), calls.map(item => item.input.slice(-200)).join('\n---\n'));
    await wait(() => r.fixture.reactions.length > 0, 3);
    const reactions = JSON.stringify(r.fixture.reactions);
    assert.ok(reactions.includes('"76"') && reactions.includes('"1"'));
    assert.ok(engine.decisions.some(decision => decision.text.includes('红烧肉') && decision.outcome.startsWith('交给代理')));
    const turn = engine.agentTurns[0];
    assert.ok(turn.decision === 'reply' && turn.batch.length === 2 && turn.sent[0] === '说「第一句」');
    assert.deepEqual(turn.errands.map(errand => errand.tool), ['send_message', 'send_message', 'react']);
    // Something it was not offered is refused, not carried out.
    assert.equal(engine.agentTurns.length, 1);
    // The next batch: it stays quiet (it had just spoken, so it is reminded once, and still keeps out of it).
    r.fixture.inject([group(3, 54321, '你去哪个食堂'), group(4, 54322, '二食堂')]);
    await wait(() => engine.agentTurns.length === 2 && engine.agentTurns.at(-1).decision === 'silence');
    assert.equal(engine.agentTurns.at(-1).note, '他们在互相聊');
    assert.equal(engine.sends.confirmed, 2);
    assert.ok(directed(r.model).at(-1).input.includes('程序提醒'));
  } finally { await r.stop(); }
});

/// Someone talks to it and it is about to leave without a word: it is reminded once and then answers (with an @
/// and a reminder for later). Sticker sends go out as 动画表情.
test('spokenToButSilentIsRemindedOnce', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const reminded = messages.some(message => typeof message.content === 'string' && message.content.startsWith('程序提醒'));
    if (!reminded) return {content: '刚回过了'};
    const member = opening(messages).match(/MEMBER_[0-9a-f]{12}/)?.[0] ?? 'MEMBER_x';
    switch (results(messages).length) {
      case 0: return call('send_message', {text: '在呢在呢', at: member});
      case 1: return call('set_reminder', {minutes: 30, about: '问问他饭吃了没', say: '饭吃了没'});
      default: return {content: '被点名了'};
    }
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const called = group(31, 54321, ' 你怎么不说话');
    called.message = [{type: 'at', data: {qq: '12345'}}, {type: 'text', data: {text: ' 你怎么不说话'}}];
    r.fixture.inject([called]);
    await wait(() => engine.agentTurns.at(-1)?.note.endsWith('被点名了') === true);
    assert.equal(r.fixture.segments()[0]?.[0], 'at:');
    assert.equal(r.fixture.segments()[0]?.at(-1), 'text: 在呢在呢');
    // The note keeps every step of the turn: what it thought before the reminder too (11-03).
    assert.equal(engine.agentTurns.at(-1).note, '提醒后出声：刚回过了；被点名了');
    assert.ok(engine.agentReminders.length === 1 && engine.agentReminders[0].about === '问问他饭吃了没');
    assert.ok(JSON.stringify(QQPolicy.stickerSegment(Buffer.from([1]))).includes('动画表情'));
  } finally { await r.stop(); }
});

/// Someone reacts to the bot's own message: the agent gets a turn about it and answers.
test('aReactionToItsMessageGetsAnAnswer', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const input = opening(messages);
    if (input.includes('程序修好了')) return results(messages).length === 0 ? call('send_message', {text: '修好了，重画'}) : {content: '重画了'};
    if (input.includes('贴了 👍')) return results(messages).length === 0 ? call('send_message', {text: '又来一个'}) : {content: '又回应了'};
    // It answers on its own message too (11-02: that used to be refused as "参数不对").
    if (input.includes('贴了 😍')) {
      switch (results(messages).length) {
        case 0: return call('react', {message: '99', emoji: '赞'});
        case 1: return results(messages)[0].includes('贴了') ? call('send_message', {text: '被夸了，得意'}) : {content: '没贴上'};
        default: return {content: '回应了表情'};
      }
    }
    return results(messages).length === 0 ? call('send_message', {text: '第一句'}) : {content: '回了'};
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const called = group(51, 54321, ' 在吗');
    called.message = [{type: 'at', data: {qq: '12345'}}, {type: 'text', data: {text: ' 在吗'}}];
    r.fixture.inject([called]);
    await wait(() => engine.agentTurns.at(-1)?.note === '回了');
    // The fixture gives every sent message id 99.
    r.fixture.inject([{post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 12345, group_id: 99999, user_id: 54321,
      message_id: 99, is_add: true, likes: [{emoji_id: '128525', count: 1}], time: Date.now() / 1000}]);
    await wait(() => engine.agentTurns.at(-1)?.note === '回应了表情', 12);
    assert.ok(engine.agentTurns.at(-1).batch[0]?.startsWith('[表情]'));
    assert.deepEqual(r.fixture.segments().at(-1), ['text:被夸了，得意']);
    assert.ok(JSON.stringify(r.fixture.reactions).includes('"99"'));
    // A second reaction right after wakes it again (11-03: no more once per two minutes).
    r.fixture.inject([{post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 12345, group_id: 99999, user_id: 54321,
      message_id: 99, is_add: true, likes: [{emoji_id: '128077', count: 1}], time: Date.now() / 1000}]);
    await wait(() => engine.agentTurns.at(-1)?.note === '又回应了', 12);
    assert.deepEqual(r.fixture.segments().at(-1), ['text:又来一个']);
    // A fix for an error in this chat that now runs wakes it too, so it can redo what failed (11-03).
    assert.equal(engine.agentRepaired('nowhere', '修好了'), false);
    assert.equal(engine.agentRepaired(engine.config.targets[0].key, '程序修好了：画图'), true);
    await wait(() => engine.agentTurns.at(-1)?.note === '重画了', 12);
    assert.ok(engine.agentTurns.at(-1).batch.some(line => line.includes('[事件] 程序修好了')));
  } finally { await r.stop(); }
});

/// A slow tool does not hold up the chat: past its patience it carries on in the background, the agent answers
/// meanwhile and ends the turn, and the result wakes it again (11-01: "画图就会等到画图完成才接着回应").
/// Lookups called together run side by side, and a reaction is written by name.
test('aSlowToolCarriesOnInTheBackground', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '查到了：明天晴'};
    // The result comes in whenever it is ready: into the running turn, or as a turn of its own.
    const seenAll = messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
    if (seenAll.includes('说「查到了，明天晴」')) return {content: '说了结果'};
    if (seenAll.includes('[后台做完] ask_helper') || seenAll.includes('转到后台的事做完了')) return call('send_message', {text: '查到了，明天晴'});
    const seen = results(messages);
    switch (seen.length) {
      case 0: return call('ask_helper', {task: '明天天气'});
      case 1: return seen[0].includes('转到后台') ? call('react', {message: '61', emoji: '赞'}) : {content: '没转后台'};
      case 2: return call('send_message', {text: '我查查'});
      default: return {content: '先回了一句'};
    }
  });
  r.model.helperDelay = 1.5;
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.config.effectiveOnlineEnabled = true;
    engine.agentPatience.ask_helper = 0.3;
    engine.start();
    const called = group(61, 54321, ' 明天天气怎么样');
    called.message = [{type: 'at', data: {qq: '12345'}}, {type: 'text', data: {text: ' 明天天气怎么样'}}];
    r.fixture.inject([called]);
    await wait(() => engine.agentTurns.some(turn => turn.note === '说了结果'), 15);
    assert.deepEqual(r.fixture.segments().map(segments => segments.at(-1)), ['text:我查查', 'text:查到了，明天晴'],
      JSON.stringify(engine.agentTurns.map(turn => [turn.batch, turn.errands.map(errand => errand.tool + '→' + errand.result)])));
    assert.ok(engine.agentTurns.some(turn => turn.batch.some(line => line.startsWith('[后台做完] ask_helper'))));
    const first = engine.agentTurns[0];
    assert.deepEqual(first.errands.slice(0, 3).map(errand => errand.tool), ['ask_helper', 'react', 'send_message']);
    assert.ok(first.errands[0].result.includes('转到后台') && first.errands[1].result.includes('贴了'));
  } finally { await r.stop(); }
});

for (const active of ['check_new_messages', 'react', 'finish', false]) {
  test(`a long helper result reaches ${active ? 'the running turn through ' + active : 'a new turn'} intact`, async () => {
    const report = Array.from({length: 20}, (_, index) => `## 文献 ${index + 1}\n作者：Fixture ${index + 1}\n期刊：Test Journal (2026)\nDOI: 10.0000/test.${index + 1}\n` +
      '研究方法、实验结果与参考出处。'.repeat(150)).join('\n\n') + '\n报告结束。';
    assert.ok(report.length > 30000);
    let received = '';
    const r = await rig((purpose, messages) => {
      if (purpose !== 'director') return {hold: true};
      const content = messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
      if (content.includes('[后台做完] ask_helper') || content.includes('你之前转到后台的事做完了')) {
        received = content;
        return {content: '结果已检查'};
      }
      if (!results(messages).length) return call('ask_helper', {task: '整理二十篇文献'});
      return active ? {hold: true} : {content: '等待结果'};
    });
    try {
      const engine = r.engine;
      engine.add(engine.contacts.find(contact => contact.number === '99999'));
      const target = engine.config.targets[0];
      target.enabled = true;
      engine.config.effectiveOnlineEnabled = true;
      engine.agentPatience.ask_helper = 0;
      engine.start();
      r.fixture.inject([group(62, 54321, '整理二十篇文献')]);
      assert.ok(await wait(() => r.model.held.some(item => item.call.purpose !== 'director')));
      assert.ok(await wait(() => active ? r.model.held.some(item => item.call.purpose === 'director')
        : engine.agentTurns[0]?.note.endsWith('等待结果') && !engine.agentThinking.has(target.key)));
      const helper = r.model.held.findIndex(item => item.call.purpose !== 'director');
      r.model.held.splice(helper, 1)[0].resolve({content: report});
      if (active) {
        assert.ok(await wait(() => engine.agentJobsDone.get(target.key)?.length === 1));
        assert.equal(engine.agentJobsDone.get(target.key)[0].result, report);
        r.model.release(() => active === 'finish' ? {content: '等待结果'} :
          call(active, active === 'react' ? {message: '62', emoji: '赞'} : {}));
      }
      assert.ok(await wait(() => engine.agentTurns.at(-1)?.note.endsWith('结果已检查')));
      assert.equal(engine.agentTurns.length, active ? 1 : 2);
      assert.ok(received.includes(report), `the director must receive all ${report.length} characters of the helper report`);
      assert.ok(!engine.agentJobsDone.has(target.key));
    } finally { r.model.release(() => ({content: '测试结束'})); await r.stop(); }
  });
}

/// A turn that fails before anything went out is tried again by itself with the same batch, and the records
/// survive a restart.
test('aFailedTurnIsRetriedAndTurnsAreKept', async () => {
  let failures = 1;
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    if (failures > 0) { failures -= 1; return {content: '', tool_calls: 'broken'}; } // an unreadable reply: the turn throws
    return results(messages).length === 0 ? call('send_message', {text: '刚才卡了下，在呢'}) : {content: '重试成功'};
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    r.fixture.inject([group(41, 54321, '有人吗')]);
    await wait(() => engine.agentTurns.at(-1)?.note === '重试成功', 12);
    assert.deepEqual(r.fixture.segments()[0], ['text:刚才卡了下，在呢']);
    assert.ok(engine.agentTurns[0]?.note.includes('自动重试'));
    assert.ok(engine.agentTurns.at(-1)?.batch[0]?.endsWith('有人吗'));
    // Saved with the state: a new engine on the same directory reads them back.
    const reread = new QQEngine({allowAuthenticationUI: false, storageDirectory: r.directory});
    assert.equal(reread.agentTurns.length, engine.agentTurns.length);
  } finally { await r.stop(); }
});

/// Private chats run in agent mode too, slash commands become requests the agent handles, and the program
/// checks the asker's rights: a member cannot get someone blocked, an admin can. At the basic level the
/// agent only looks when it is called.
test('privateChatsCommandsAndPermissionLevels', async () => {
  // The agent asks manage_chat to block 77777 on behalf of the message, then tells the person what the tool said.
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const seen = results(messages);
    switch (seen.length) {
      case 0: {
        const asked = opening(messages).includes('"message":"22"') ? '22' : '21';
        return call('manage_chat', {action: 'block', argument: '77777', requested_by: asked});
      }
      case 1: return call('send_message', {text: seen[0].split('\n').slice(1).join(' ')});
      default: return {content: '照实转告'};
    }
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '54321' && !contact.group));
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    for (const target of engine.config.targets) target.enabled = true;
    engine.saveAgentLevels({'group:99999': 'basic'});
    engine.start();
    r.fixture.inject([friend(21, '/拉黑 77777')]);
    await wait(() => engine.sends.confirmed >= 1);
    assert.ok(!engine.config.isBlocked('77777'));
    assert.ok(r.fixture.segments().at(-1)?.some(segment => segment.includes('只有管理员')), JSON.stringify(r.fixture.segments()));
    await wait(() => engine.agentTurns.at(-1)?.note === '照实转告');
    assert.equal(engine.agentTurns.at(-1)?.errands[0]?.tool, 'manage_chat');
    // The same request from an admin goes through.
    engine.config.adminIDs = ['54321'];
    r.fixture.inject([friend(22, '帮我把 77777 拉黑')]);
    await wait(() => engine.sends.confirmed >= 2);
    assert.ok(engine.config.isBlocked('77777'));
    assert.ok(r.fixture.segments().at(-1)?.some(segment => segment.includes('已拉黑 77777')), JSON.stringify(r.fixture.segments()));
    // Basic level in the group: a message that does not call the bot never reaches the director. Counted once
    // the private chat's turn has fully finished.
    await wait(() => engine.agentStates.every(row => row.thinkingSince === undefined) && engine.agentTurns.at(-1)?.note === '照实转告');
    await pause(300);
    const before = directed(r.model).length;
    r.fixture.inject([group(31, 54322, '随便聊聊天气')]);
    await wait(() => engine.decisions.some(decision => decision.text === '随便聊聊天气'), 3);
    assert.ok(engine.decisions.some(decision => decision.text === '随便聊聊天气' && decision.outcome.includes('基础权限')));
    await pause(1000);
    assert.equal(directed(r.model).length, before);
  } finally { await r.stop(); }
});

/// 11-03: a bare filler word is not sent (the agent hears why), and a leading "草，" is dropped before sending.
test('aBareFillerWordIsNotSent', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    switch (results(messages).length) {
      case 0: return call('send_message', {text: '草'});
      case 1: return call('send_message', {text: '草，这图配色挺好'});
      default: return {content: '回完了'};
    }
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    r.fixture.inject([group(1, 54321, '@大肥鱼 看我新画的图')]);
    await wait(() => engine.agentTurns[0]?.note === '回完了');
    assert.deepEqual(r.fixture.segments(), [['text:这图配色挺好']]);
    assert.ok(engine.agentTurns[0].errands[0].result.includes('没发'));
  } finally { await r.stop(); }
});

/// What runs the bot (model, version, platform) is told to the owner and bot admins only (11-03: "不许让别人查我的这个").
test('onlyAdminsLearnWhatRunsTheBot', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const seen = results(messages);
    return seen.length === 0 ? call('model_info', {requested_by: '71'}) : {content: '结果：' + seen[0]};
  });
  try {
    const engine = r.engine;
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const asked = group(71, 54321, ' 你是什么模型');
    asked.message = [{type: 'at', data: {qq: '12345'}}, {type: 'text', data: {text: ' 你是什么模型'}}];
    r.fixture.inject([asked]);
    await wait(() => engine.agentTurns.at(-1)?.note?.startsWith('结果：'));
    assert.match(engine.agentTurns.at(-1).note, /没查：.*只告诉主人和机器人管理员/);
    // A bot admin asking (or a private chat with one) is answered.
    engine.config.adminIDs = ['54321'];
    assert.equal(engine.agentAskedByAdmin('71', ['71'], {71: {sender: '54321'}}, engine.config.targets[0]), true);
    assert.equal(engine.agentAskedByAdmin('72', ['71'], {71: {sender: '54321'}}, engine.config.targets[0]), false, 'a message this turn did not see');
  } finally { await r.stop(); }
});

test('modelInfoAsksForTheDirectorIdentity', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    return results(messages).length === 0 ? call('model_info', {requested_by: '71'}) : {content: '查完了'};
  });
  const requests = [];
  r.engine.modelClient.modelIdentity = async request => {
    requests.push(request);
    return {text: JSON.stringify({text: '模型信息'})};
  };
  try {
    const engine = r.engine;
    engine.config.adminIDs = ['54321'];
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const asked = group(71, 54321, '你是什么模型');
    asked.message.unshift({type: 'at', data: {qq: '12345'}});
    r.fixture.inject([asked]);
    assert.ok(await wait(() => engine.agentTurns.at(-1)?.note === '查完了'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].purpose, 'director');
    assert.equal(engine.agentTurns.at(-1).errands[0].result, '模型信息');
  } finally { await r.stop(); }
});

test('modelInfoRecognizesAnAdminRequestFromThePreviousTurn', async () => {
  const r = await rig((purpose, messages) => {
    if (purpose !== 'director') return {content: '不用'};
    const second = opening(messages).includes('这一批新消息（从旧到新）：72');
    assert.ok(opening(messages).includes('"message":"-71"'));
    return results(messages).length === 0 ? call('model_info', {requested_by: '-71'})
      : {content: second ? '第二次查完了' : '第一次查完了'};
  });
  const requests = [];
  r.engine.modelClient.modelIdentity = async request => {
    requests.push(request);
    return {text: JSON.stringify({text: '模型信息'})};
  };
  try {
    const engine = r.engine;
    engine.config.adminIDs = ['54321'];
    engine.add(engine.contacts.find(contact => contact.number === '99999'));
    engine.config.targets[0].enabled = true;
    engine.start();
    const asked = group(-71, 54321, '你是什么模型');
    asked.sender.role = 'owner';
    asked.message.unshift({type: 'at', data: {qq: '12345'}});
    r.fixture.inject([asked]);
    assert.ok(await wait(() => engine.agentTurns.at(-1)?.note === '第一次查完了'));
    assert.equal(requests.length, 1);
    r.fixture.inject([group(72, 54322, '大肥鱼，刚才那个问题呢')]);
    assert.ok(await wait(() => engine.agentTurns.at(-1)?.note === '第二次查完了'));
    assert.equal(engine.agentTurns.at(-1).errands[0].result, '模型信息');
    assert.equal(requests.length, 2);
  } finally { await r.stop(); }
});
