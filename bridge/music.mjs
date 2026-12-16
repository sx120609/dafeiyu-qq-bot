// Songs for the bot's compose_music tool (11-13: "加一个创作音乐的功能", "让肥鱼多自由发挥"): MiniMax Music 3 on the
// RTX 5090 server, reached over SSH with the key this computer keeps (host alias gpu5090 in ~/.ssh/config). The bot
// writes the description and lyrics itself; nothing here shapes them. scripts/gpu-music/compose.py is copied to the
// server's ~/dafeiyu-music the first time, the song is made there (about as long as it plays), the MP3 is read back
// and deleted. One song at a time: the model needs 23 GB of the shared GPU.
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const script=path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))),'scripts','gpu-music','compose.py');
const ssh=(config,command,{input,timeout=60_000,signal,binary=false}={})=>new Promise((resolve,reject)=>{
  signal?.throwIfAborted();
  const child=spawn(config.ssh||'ssh',['-o','BatchMode=yes','-o','ConnectTimeout=15',config.musicHost||'gpu5090',command],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const out=[],err=[];child.stdout.on('data',d=>out.push(d));child.stderr.on('data',d=>err.push(d));
  const timer=setTimeout(()=>child.kill(),timeout);
  const abort=()=>child.kill();signal?.addEventListener('abort',abort,{once:true});
  child.on('error',error=>{clearTimeout(timer);reject(new Error('连不上 5090：'+error.message));});
  child.on('close',code=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);
    const data=Buffer.concat(out);resolve({code,out:binary?data:data.toString('utf8'),err:Buffer.concat(err).toString('utf8')});});
  child.stdin.on('error',()=>{});child.stdin.end(input??'');
});

function sshFailure(result){
  // 2026-12-16: "Find the root cause and fix it in the code": the last SSH line loses the failed handshake phase.
  // Put the cause first so the background job's 40-character preview does not end at an unexplained "Connect".
  const lines=result.err.trim().split(/\r?\n/).filter(Boolean);
  const reason=lines.includes('Connection timed out during banner exchange')?'SSH 服务端握手超时：':'';
  return reason+(lines.join('；')||`连接未完成（退出码 ${result.code??'未知'}）`).slice(0,200);
}

export async function checkMusicConnection(config,{signal,run=ssh}={}){
  // 2026-12-16: "Find the root cause and fix it in the code": a loaded retry patch does not prove SSH recovered.
  // Authenticate and execute a no-op; a TCP connection alone can be accepted by a tunnel without reaching SSH.
  signal?.throwIfAborted();
  const result=await run(config,'true',{timeout:30_000,signal});
  signal?.throwIfAborted();
  if(result.code!==0)throw Object.assign(new Error('5090 SSH 连通性检查失败：'+sshFailure(result)),{status:503});
}

async function connect(config,command,options,run){
  // 2026-12-16: "Find the root cause and fix it in the code": a banner timeout happens before the command runs.
  // Retry only proven connection failures; replaying a command after an ambiguous disconnect could compose twice.
  for(let attempt=0;attempt<3;attempt++){
    options.signal?.throwIfAborted();
    const result=await run(config,command,options);
    options.signal?.throwIfAborted();
    const unconnected=result.code===255&&!result.out.length&&
      /^(?:Connection timed out during banner exchange|ssh: connect to host .+ port \d+: (?:Connection timed out|Operation timed out|Connection refused|No route to host|Network is unreachable))\r?$/m.test(result.err);
    if(!unconnected)return result;
    if(attempt===2)throw Object.assign(new Error('连不上 5090：'+sshFailure(result)+'（SSH 建连失败，远程命令尚未执行）'),{status:503});
  }
}

let queue=Promise.resolve(),installed=null;
/** {audio (MP3 bytes), seconds, took}. */
export function composeMusic({prompt,lyrics='',seconds=60},config,{signal,run=ssh}={}){
  const make=async()=>{
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)throw Object.assign(new Error('音乐描述要 1–4000 字'),{status:400});
    if(typeof lyrics!=='string'||lyrics.length>6000)throw Object.assign(new Error('歌词太长了（最多 6000 字）'),{status:400});
    const duration=Math.max(10,Math.min(300,Number(seconds)||60));
    // The script on the server follows the one in this repository.
    const source=await fs.readFile(script,'utf8');
    if(installed!==source){
      const copied=await connect(config,'mkdir -p ~/dafeiyu-music && cat > ~/dafeiyu-music/compose.py',{input:source,signal},run);
      if(copied.code!==0)throw new Error('5090 连不上或写不进去：'+(copied.err.trim().split('\n').pop()||copied.code));
      installed=source;
    }
    const model=config.musicModelDir||'$HOME/liubei-music/model',python=config.musicPython||'$HOME/liubei-music/venv/bin/python';
    const made=await connect(config,`cd ~/dafeiyu-music && MUSIC_MODEL_DIR="${model}" "${python}" compose.py 2>>~/dafeiyu-music/compose.err`,
      {input:JSON.stringify({prompt:prompt.trim(),lyrics:lyrics.trim(),duration}),timeout:(duration*2+180)*1000,signal},run);
    let result;try{result=JSON.parse(made.out.trim().split('\n').pop());}catch{}
    if(!result)throw new Error('5090 上的作曲没跑完'+(made.code?`（退出码 ${made.code}）`:'')+(made.err.trim()?'：'+made.err.trim().split('\n').pop().slice(0,200):''));
    if(result.error)throw Object.assign(new Error(result.error),{status:503});
    if(!/^\/[\w\/.-]+\.mp3$/.test(result.file))throw new Error('5090 返回的文件名不对');
    // 2026-11-29: "Find the root cause and fix it in the code": a broken SSH transfer must not lose a finished song.
    // Keep the remote copy until a complete transfer succeeds, so retries read the same song instead of composing again.
    let fetched,failure;
    for(let attempt=0;attempt<3;attempt++){
      signal?.throwIfAborted();
      try{
        fetched=await run(config,`cat '${result.file}'`,{timeout:120_000,signal,binary:true});
        signal?.throwIfAborted();
        if(fetched.code===0&&fetched.out.length>=1000){failure=null;break;}
        failure=new Error(`从 5090 取回音乐失败（退出码 ${fetched.code??'未知'}，收到 ${fetched.out.length} 字节）`+
          (fetched.err.trim()?'：'+fetched.err.trim().split('\n').pop().slice(0,200):''));
      }catch(error){failure=error;}
    }
    signal?.throwIfAborted();
    if(failure)throw failure;
    // Cleanup cannot invalidate audio already received; leave the server copy if its SSH connection fails.
    try{await run(config,`rm -f '${result.file}'`,{signal});}catch{}
    return {audio:fetched.out,seconds:result.seconds,took:result.took};
  };
  const next=queue.then(make,make);queue=next.catch(()=>{});return next;
}
