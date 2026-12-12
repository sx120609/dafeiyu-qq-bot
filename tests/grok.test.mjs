// Grok Build as the bot's X and web search (bridge/grok.mjs): only its web search tool, its answer and cost read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {grokSearch, grokPrompt} from '../bridge/grok.mjs';

test('Grok searches with web_search alone and its answer, links and cost come back', async () => {
  let call;
  const run = async (file, args, options) => {
    call = {file, args, env: options.env, cwd: options.cwd};
    return {code: 0, err: '', out: JSON.stringify({text: '结论：发了新功能。\n1. 2026-11-02 https://x.com/someone/status/1 （转发）', stopReason: 'end_turn',
      usage: {input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40}, total_cost_usd: 0.3, modelUsage: {'grok-4.7-build': {inputTokens: 100, outputTokens: 20}}})};
  };
  const config = {tempRoot: os.tmpdir(), grok: 'C:/grok/grok.exe'};
  const found = await grokSearch({query: '@someone 最近发了什么', scope: 'x'}, config, {run});
  assert.equal(call.file, 'C:/grok/grok.exe');
  const flag = name => call.args[call.args.indexOf(name) + 1];
  assert.equal(flag('--tools'), 'web_search', 'its only tool');
  for (const tool of ['run_terminal_cmd', 'task', 'web_fetch', 'read_file', 'write']) assert.ok(flag('--disallowed-tools').split(',').includes(tool), tool);
  assert.ok(call.args.includes('--no-subagents')); assert.equal(flag('--output-format'), 'json');
  assert.match(flag('-p'), /只在 X/); assert.match(flag('-p'), /@someone 最近发了什么/);
  assert.ok(call.env.GROK_WEB_SEARCH_MODEL, 'web search gets a model even when the config leaves it empty');
  assert.equal(found.model, 'grok-4.7-build'); assert.deepEqual(found.sources, ['https://x.com/someone/status/1']);
  assert.equal(found.usage.cost_usd, 0.3); assert.equal(found.usage.prompt_tokens_details.cached_tokens, 40);
  assert.match(grokPrompt('x'), /X（推特）和全网/, 'the default searches X and the web');
  await assert.rejects(grokSearch({query: ''}, config, {run}), /1–500/);
  await assert.rejects(grokSearch({query: 'x'}, config, {run: async () => ({out: 'You are not authenticated.', err: ''})}), /grok login/);
  await assert.rejects(grokSearch({query: 'x'}, config, {run: async () => ({out: JSON.stringify({text: '', stopReason: 'max_turn_requests'}), err: ''})}), /没收住/);
});

test('Grok preserves structured failures instead of diagnosing every login mention as missing credentials', async () => {
  const config = {tempRoot: os.tmpdir()};
  const run = async () => ({code: 1, err: '', out: JSON.stringify({type: 'error',
    message: 'Failed to load authentication settings: invalid TOML'})});
  await assert.rejects(grokSearch({query: 'x'}, config, {run}), error => {
    assert.match(error.message, /invalid TOML/);
    assert.doesNotMatch(error.message, /grok login/);
    return true;
  });
});

test('Grok identifies the real headless sign-in failure and can succeed after login', async () => {
  const config = {tempRoot: os.tmpdir()};
  const run = async () => ({code: 1, err: '', out: JSON.stringify({type: 'error',
    message: 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code'})});
  await assert.rejects(grokSearch({query: 'x'}, config, {run}), error => {
    assert.equal(error.code, 'GROK_AUTH_REQUIRED');
    assert.match(error.message, /grok login/);
    return true;
  });
  const found = await grokSearch({query: 'x'}, config, {run: async () => ({code: 0, err: '',
    out: JSON.stringify({text: 'Search result after login'})})});
  assert.equal(found.text, 'Search result after login');
});

test('Grok does not return partial text from an unsuccessful process or an error result', async () => {
  const config = {tempRoot: os.tmpdir()};
  for (const result of [
    {code: 1, err: 'Search service unavailable', out: JSON.stringify({text: 'Partial answer'})},
    {code: 0, err: '', out: JSON.stringify({type: 'error', text: 'Partial answer', message: 'Search service unavailable'})},
  ]) {
    await assert.rejects(grokSearch({query: 'x'}, config, {run: async () => result}), /Search service unavailable/);
  }
});
