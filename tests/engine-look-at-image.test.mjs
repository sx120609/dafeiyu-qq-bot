import test from 'node:test';
import assert from 'node:assert/strict';
import {agentMethods} from '../engine/QQEngine.agent.mjs';
import {mediaMethods} from '../engine/QQAgentMedia.mjs';
import {QQIncomingImages} from '../engine/QQIncomingImages.mjs';
import {QQIncomingImage} from '../engine/core/QQPolicy.mjs';
import {png} from './engine-fixtures.mjs';

const target = {key: 'group:99999', number: '99999', group: true};
const oldURL = 'https://gchat.qpic.cn/expired';
const freshURL = 'https://gchat.qpic.cn/fresh';
const picture = url => ({type: 'image', data: {file: 'synthetic.png', url}});

function rig({cached = oldURL, segments = [picture(freshURL)], unavailable = false, group = 99999} = {}) {
  const actions = [], downloads = [], descriptions = [];
  const engine = {...agentMethods, ...mediaMethods,
    config: {effectiveVisionEnabled: true, expectedSelfID: '12345', ai: {}},
    groupRecentInputs: new Map([[target.key, cached ? {'71': {
      images: [new QQIncomingImage({file: 'synthetic.png', url: cached})], media: []
    }} : {}]]),
    connection: {async action(name, params) {
      actions.push({name, params});
      if (unavailable) throw new Error('QQ message unavailable');
      assert.equal(name, 'get_msg');
      return {data: {message_id: 71, message_type: 'group', group_id: group, message: segments}};
    }},
    incomingImageLoader: new QQIncomingImages({session: async url => {
      downloads.push(url);
      return url === oldURL ? new Response('expired', {status: 403}) : new Response(png());
    }}),
    check() {},
    chatLabel: () => 'Synthetic group',
    modelClient: {async describeForAgent(request) {
      descriptions.push(request);
      assert.ok(request.images.length);
      for (const frame of request.images) assert.deepEqual([...frame.subarray(0, 2)], [255, 216]);
      return 'synthetic screenshot';
    }}
  };
  const signal = new AbortController().signal, reserve = () => {};
  const context = {target, epoch: 1, key: 'synthetic-key', signal, reserve};
  const look = () => engine.agentErrand('look_at_image', JSON.stringify({message: '71', question: 'Read the screenshot'}),
    target, context.epoch, context.key, reserve, signal);
  return {engine, actions, downloads, descriptions, context, look};
}

test('look_at_image refreshes an expired cached URL just as read_file does', async () => {
  const r = rig();
  const result = await r.look();
  assert.match(await r.engine.agentReadFile({message: '71'}, r.context), /synthetic screenshot/);
  assert.equal(result, 'synthetic screenshot');
  assert.ok(r.actions.some(action => action.name === 'get_msg' && action.params.message_id === '71'));
  assert.ok(r.downloads.includes(freshURL));
  assert.equal(r.descriptions[0].question, 'Read the screenshot');
  assert.equal(r.descriptions[0].signal, r.context.signal);
  assert.equal(r.descriptions[0].reserve, r.context.reserve);
});

test('look_at_image opens all pictures of a message no longer cached in memory', async () => {
  const r = rig({cached: undefined, segments: [picture(freshURL), picture(freshURL + '-2')]});
  r.engine.groupRecentInputs.clear();
  assert.equal(await r.look(), 'synthetic screenshot');
  assert.equal(r.descriptions[0].images.length, 2);
});

test('look_at_image keeps the cached fallback when QQ cannot return the message', async () => {
  const r = rig({cached: freshURL, unavailable: true});
  assert.equal(await r.look(), 'synthetic screenshot');
  assert.deepEqual(r.downloads, [freshURL]);
});

test('look_at_image does not load a message returned from another group', async () => {
  const r = rig({group: 88888});
  r.engine.groupRecentInputs.clear();
  assert.equal(await r.look(), '那条消息没有图，或者已经找不到了。');
  assert.equal(r.downloads.length, 0);
  assert.equal(r.descriptions.length, 0);
});

test('look_at_image handles a message without images and respects disabled vision', async () => {
  const r = rig({segments: [{type: 'text', data: {text: 'synthetic'}}]});
  r.engine.groupRecentInputs.clear();
  assert.equal(await r.look(), '那条消息没有图，或者已经找不到了。');
  r.engine.config.effectiveVisionEnabled = false;
  r.actions.length = 0;
  assert.equal(await r.look(), '识图没开，看不了图。');
  assert.equal(r.actions.length, 0);
  assert.equal(r.downloads.length, 0);
});
