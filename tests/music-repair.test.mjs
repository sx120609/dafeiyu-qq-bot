import test from 'node:test';
import assert from 'node:assert/strict';
import {startSelfRepair} from '../bridge/repair-host.mjs';
import * as music from '../bridge/music.mjs';

const repair = {message: 'compose_music SSH timeout', summary: 'Connection retry code updated', context: {tool: 'compose_music', chatKey: 'group:1'}};

async function announcement(checkMusic, item = repair) {
  const calls = [], config = {musicHost: 'test-gpu'};
  const host = {panelCall: async (action, body) => {
    if (!action) return {connected: true, running: true};
    calls.push({action, ...body});
  }};
  const wired = await startSelfRepair({config, host, existing: {}, checkMusic});
  await wired.announce(item);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'repaired');
  assert.equal(calls[0].target, 'group:1');
  return {note: calls[0].note, config};
}

test('deploying a music repair does not claim recovery while SSH still times out', async () => {
  let checked;
  const {note, config} = await announcement(async config => {
    checked = config;
    throw new Error('Connection timed out during banner exchange');
  });
  assert.equal(checked, config, 'deployment must check the configured SSH service');
  assert.match(note, /代码已加载/);
  assert.match(note, /SSH.*未通过.*Connection timed out during banner exchange/);
  assert.doesNotMatch(note, /程序修好了|已经修复并生效|现在重新做一遍/);
});

test('a successful SSH probe reports only the verified connectivity before inviting a retry', async () => {
  let checks = 0;
  const {note} = await announcement(async () => { checks++; });
  assert.equal(checks, 1);
  assert.match(note, /SSH.*已通过/);
  assert.match(note, /尚未验证完整作曲/);
  assert.match(note, /现在重新做一遍/);
  assert.doesNotMatch(note, /程序修好了|已经修复并生效/);
});

test('unrelated repairs do not depend on the music server', async () => {
  const {note} = await announcement(async () => assert.fail('unexpected music check'), {...repair, context: {...repair.context, tool: 'read_file'}});
  assert.match(note, /已经修复并生效/);
});

test('the music readiness probe authenticates and runs only a read-only SSH command', async () => {
  const config = {ssh: 'custom-ssh', musicHost: 'test-gpu'}, controller = new AbortController();
  let calls = 0;
  await music.checkMusicConnection(config, {signal: controller.signal, run: async (received, command, options) => {
    calls++;
    assert.equal(received, config);
    assert.equal(command, 'true');
    assert.equal(options.signal, controller.signal);
    assert.equal(options.timeout, 30_000);
    assert.equal(options.input, undefined);
    return {code: 0, out: '', err: ''};
  }});
  assert.equal(calls, 1);
  for (const failure of [
    {code: 255, out: '', err: 'Connection timed out during banner exchange\n'},
    {code: 255, out: '', err: 'Permission denied (publickey).\n'},
    {code: null, out: '', err: ''},
  ]) {
    await assert.rejects(music.checkMusicConnection(config, {run: async () => failure}), error => {
      assert.equal(error.status, 503);
      assert.match(error.message, /SSH/);
      if (failure.err) assert.ok(error.message.includes(failure.err.trim()));
      return true;
    });
  }
});
