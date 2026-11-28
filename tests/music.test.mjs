// Songs from the GPU server for compose_music (bridge/music.mjs): the script goes up once, the job and the MP3 come back.
import test from 'node:test';
import assert from 'node:assert/strict';
import {composeMusic} from '../bridge/music.mjs';

test('a song is made on the GPU server and its MP3 read back; the server says why when it cannot', async () => {
  const calls = [], mp3 = Buffer.alloc(4000, 7);
  let answer = JSON.stringify({file: '/home/u/dafeiyu-music/out/abc.mp3', seconds: 30, took: 33});
  const run = async (config, command, {input, binary} = {}) => {
    calls.push({command, input});
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) return {code: 0, out: '', err: ''};
    if (command.includes('compose.py 2>>')) return {code: 0, out: 'loading\n' + answer + '\n', err: ''};
    if (command.startsWith('cat ')) return {code: 0, out: binary ? mp3 : '', err: ''};
    if (command.startsWith('rm -f ')) return {code: 0, out: '', err: ''};
    throw new Error('unexpected ' + command);
  };
  const song = await composeMusic({prompt: '海边夏天的流行歌', lyrics: '[Chorus]\n游呀游', seconds: 999}, {musicHost: 'gpu5090'}, {run});
  assert.deepEqual(song.audio, mp3); assert.equal(song.seconds, 30);
  assert.match(calls[0].input, /MiniMax Music 3/, 'the script goes up first');
  const job = JSON.parse(calls[1].input);
  assert.equal(job.duration, 300, 'at most five minutes'); assert.equal(job.lyrics, '[Chorus]\n游呀游'); assert.equal(job.prompt, '海边夏天的流行歌');
  assert.equal(calls[2].command, "cat '/home/u/dafeiyu-music/out/abc.mp3'");
  assert.equal(calls[3].command, "rm -f '/home/u/dafeiyu-music/out/abc.mp3'", 'delete only after receiving the song');
  // The same script is not sent again.
  await composeMusic({prompt: 'x', seconds: 20}, {}, {run});
  assert.equal(calls.filter(call => call.command.includes('cat > ~/dafeiyu-music')).length, 1);
  answer = JSON.stringify({error: '5090 的显存正被别的任务占着'});
  await assert.rejects(composeMusic({prompt: 'x'}, {}, {run}), e => e.status === 503 && /显存/.test(e.message));
  answer = JSON.stringify({file: '/tmp/../etc/passwd; rm -rf ~', seconds: 1});
  await assert.rejects(composeMusic({prompt: 'x'}, {}, {run}), /文件名不对/);
  await assert.rejects(composeMusic({prompt: ''}, {}, {run}), /1–4000/);
});

test('an interrupted MP3 transfer retries the same file without composing again', async () => {
  const calls = [], mp3 = Buffer.alloc(4000, 7), file = '/home/u/dafeiyu-music/out/retry.mp3';
  let downloads = 0;
  const run = async (config, command, {binary} = {}) => {
    calls.push(command);
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) return {code: 0, out: '', err: ''};
    if (command.includes('compose.py 2>>')) return {code: 0, out: JSON.stringify({file, seconds: 30, took: 33}), err: ''};
    if (command.startsWith('cat ')) {
      assert.equal(binary, true);
      downloads++;
      return downloads === 1
        ? {code: 255, out: mp3.subarray(0, 2000), err: 'Connection reset by peer'}
        : {code: 0, out: mp3, err: ''};
    }
    if (command.startsWith('rm -f ')) return {code: 0, out: '', err: ''};
    throw new Error('unexpected ' + command);
  };
  const song = await composeMusic({prompt: 'A summer song'}, {}, {run});
  assert.deepEqual(song.audio, mp3);
  assert.equal(downloads, 2);
  assert.equal(calls.filter(command => command.includes('compose.py 2>>')).length, 1);
  assert.deepEqual(calls.filter(command => command.startsWith('cat ')), [`cat '${file}'`, `cat '${file}'`]);
  assert.equal(calls.at(-1), `rm -f '${file}'`);
});

test('cleanup failure does not discard a downloaded song', async () => {
  const mp3 = Buffer.alloc(4000, 7);
  for (const throws of [false, true]) {
    let cleaned = false;
    const run = async (config, command) => {
      if (command.includes('cat > ~/dafeiyu-music/compose.py')) return {code: 0, out: '', err: ''};
      if (command.includes('compose.py 2>>')) return {code: 0, out: JSON.stringify({file: '/home/u/dafeiyu-music/out/cleanup.mp3'}), err: ''};
      if (command.startsWith('cat ')) return {code: 0, out: mp3, err: ''};
      if (command.startsWith('rm -f ')) {
        cleaned = true;
        if (throws) throw new Error('Connection reset by peer');
        return {code: 1, out: '', err: 'Permission denied'};
      }
      throw new Error('unexpected ' + command);
    };
    assert.deepEqual((await composeMusic({prompt: 'A summer song'}, {}, {run})).audio, mp3);
    assert.equal(cleaned, true);
  }
});

test('failed transfers retain the remote file and report the SSH error', async () => {
  let downloads = 0;
  const run = async (config, command) => {
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) return {code: 0, out: '', err: ''};
    if (command.includes('compose.py 2>>')) return {code: 0, out: JSON.stringify({file: '/home/u/dafeiyu-music/out/failed.mp3'}), err: ''};
    assert.equal(command, "cat '/home/u/dafeiyu-music/out/failed.mp3'");
    downloads++;
    return {code: 255, out: Buffer.alloc(2000), err: 'Connection reset by peer\n'};
  };
  await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run}), /取回音乐失败.*255.*2000.*Connection reset by peer/);
  assert.equal(downloads, 3);
});

test('cancelled transfers do not retry or delete the server copy', async () => {
  const controller = new AbortController();
  let downloads = 0;
  const run = async (config, command) => {
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) return {code: 0, out: '', err: ''};
    if (command.includes('compose.py 2>>')) return {code: 0, out: JSON.stringify({file: '/home/u/dafeiyu-music/out/cancelled.mp3'}), err: ''};
    assert.equal(command, "cat '/home/u/dafeiyu-music/out/cancelled.mp3'");
    downloads++;
    controller.abort();
    return {code: null, out: Buffer.alloc(2000), err: ''};
  };
  await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run, signal: controller.signal}), {name: 'AbortError'});
  assert.equal(downloads, 1);
});
