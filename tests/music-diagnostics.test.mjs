import test from 'node:test';
import assert from 'node:assert/strict';
import {checkMusicConnection, composeMusic} from '../bridge/music.mjs';

const failure = {code: 255, out: '', err: 'Connection timed out during banner exchange\r\nConnection to 192.0.2.1 port 2222 timed out\r\n'};

test('a music connection failure preserves the handshake cause in the background job preview', async () => {
  let attempts = 0;
  await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run: async () => {
    attempts++;
    return failure;
  }}), error => {
    assert.equal(error.status, 503);
    assert.match(('没做出来：' + error.message).slice(0, 40), /SSH.*握手超时/);
    assert.match(error.message, /Connection timed out during banner exchange/);
    assert.match(error.message, /Connection to 192\.0\.2\.1 port 2222 timed out/);
    assert.match(error.message, /远程命令尚未执行/);
    return true;
  });
  assert.equal(attempts, 3);
});

test('the readiness probe preserves the same SSH handshake diagnostic', async () => {
  await assert.rejects(checkMusicConnection({}, {run: async () => failure}), error => {
    assert.equal(error.status, 503);
    assert.match(error.message, /SSH.*握手超时/);
    assert.match(error.message, /Connection timed out during banner exchange/);
    assert.match(error.message, /Connection to 192\.0\.2\.1 port 2222 timed out/);
    return true;
  });
});
