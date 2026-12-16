import test from 'node:test';
import assert from 'node:assert/strict';

const timeout = {code: 255, out: '', err: 'Connection timed out during banner exchange\nConnection to 192.0.2.1 port 2222 timed out\n'};
const mp3 = Buffer.alloc(4000, 7);
const complete = {code: 0, out: JSON.stringify({file: '/home/u/dafeiyu-music/out/song.mp3', seconds: 30, took: 33}), err: ''};
const ok = {code: 0, out: '', err: ''};

test('SSH handshake timeouts retry script upload and composition with the same input', async () => {
  const {composeMusic} = await import('../bridge/music.mjs?connection-recovery');
  const uploads = [], jobs = [];
  let downloads = 0;
  const run = async (config, command, options) => {
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) {
      uploads.push(options.input);
      return uploads.length < 2 ? timeout : ok;
    }
    if (command.includes('compose.py 2>>')) {
      jobs.push(options.input);
      return jobs.length < 3 ? timeout : complete;
    }
    if (command.startsWith('cat ')) { downloads++; return {...ok, out: mp3}; }
    assert.equal(command, "rm -f '/home/u/dafeiyu-music/out/song.mp3'");
    return ok;
  };
  const song = await composeMusic({prompt: 'A summer song', lyrics: '[Chorus]\nSwim', seconds: 30}, {}, {run});
  assert.deepEqual(song.audio, mp3);
  assert.equal(uploads.length, 2);
  assert.equal(new Set(uploads).size, 1);
  assert.equal(jobs.length, 3);
  assert.equal(new Set(jobs).size, 1);
  assert.deepEqual(JSON.parse(jobs[0]), {prompt: 'A summer song', lyrics: '[Chorus]\nSwim', duration: 30});
  assert.equal(downloads, 1);
});

test('persistent connection failures report an unavailable SSH service and release the music queue', async () => {
  for (const stage of ['upload', 'compose']) {
    const {composeMusic} = await import(`../bridge/music.mjs?unavailable-${stage}`);
    let connected = false, attempts = 0, downloads = 0;
    const run = async (config, command) => {
      const upload = command.includes('cat > ~/dafeiyu-music/compose.py');
      const compose = command.includes('compose.py 2>>');
      if (!connected && (stage === 'upload' ? upload : compose)) { attempts++; return timeout; }
      if (upload) return ok;
      if (compose) { assert.equal(connected, true); return complete; }
      if (command.startsWith('cat ')) { downloads++; return {...ok, out: mp3}; }
      assert.equal(command, "rm -f '/home/u/dafeiyu-music/out/song.mp3'");
      return ok;
    };
    await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run}), error => {
      assert.equal(error.status, 503);
      assert.match(error.message, /SSH.*尚未执行/);
      assert.match(error.message, /Connection to 192\.0\.2\.1 port 2222 timed out/);
      return true;
    });
    assert.equal(attempts, 3);
    assert.equal(downloads, 0);
    connected = true;
    assert.deepEqual((await composeMusic({prompt: 'A summer song'}, {}, {run})).audio, mp3);
    assert.equal(downloads, 1);
  }
});

test('connection refusal before command execution can recover without a second tool call', async () => {
  const {composeMusic} = await import('../bridge/music.mjs?connection-refused');
  let attempts = 0;
  const run = async (config, command) => {
    if (command.includes('cat > ~/dafeiyu-music/compose.py')) return ok;
    if (command.includes('compose.py 2>>')) {
      return ++attempts === 1 ? {code: 255, out: '', err: 'ssh: connect to host 192.0.2.1 port 2222: Connection refused\r\n'} : complete;
    }
    return {...ok, out: command.startsWith('cat ') ? mp3 : ''};
  };
  assert.deepEqual((await composeMusic({prompt: 'A summer song'}, {}, {run})).audio, mp3);
  assert.equal(attempts, 2);
});

test('ambiguous SSH disconnects and remote failures never repeat composition', async () => {
  const {composeMusic} = await import('../bridge/music.mjs?no-duplicate-composition');
  for (const failure of [
    {code: 255, out: '', err: 'Connection reset by peer\n'},
    {code: 255, out: '', err: 'Connection to 192.0.2.1 port 2222 timed out\n'},
    {code: 255, out: '', err: 'Permission denied (publickey).\n'},
    {...timeout, out: 'loading model\n'},
    {...timeout, code: 1},
  ]) {
    let attempts = 0;
    const run = async (config, command) => {
      if (command.includes('cat > ~/dafeiyu-music/compose.py')) return ok;
      assert.match(command, /compose\.py 2>>/);
      attempts++;
      return failure;
    };
    await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run}), /作曲没跑完/);
    assert.equal(attempts, 1);
  }
});

test('cancellation during an SSH handshake failure prevents retries and later commands', async () => {
  const {composeMusic} = await import('../bridge/music.mjs?connection-cancelled');
  const controller = new AbortController();
  let attempts = 0;
  const run = async () => { attempts++; controller.abort(); return timeout; };
  await assert.rejects(composeMusic({prompt: 'A summer song'}, {}, {run, signal: controller.signal}), {name: 'AbortError'});
  assert.equal(attempts, 1);
});
