#!/usr/bin/env node
'use strict';
/*
 * Ponte V380 -> H.264 para Windows (substitui o binario Linux "v380" + run.sh).
 *
 * Porta em Node.js do protocolo LAN do projeto prsyahmi/v380 (MIT), sem
 * dependencias externas. Conecta na camera V380, recebe os frames H.264 e:
 *
 *   node v380-bridge.js <rtsp://saida>   -> transcodifica com ffmpeg e publica via RTSP
 *                                           (modo usado pelo go2rtc: exec:... {output})
 *   node v380-bridge.js --raw            -> escreve H.264 bruto no stdout (para testes)
 *
 * Tempo dos quadros: cada quadro de video da V380 comeca com 16 bytes antes do H.264
 * ([0..3] numero, [4..5] tipo, [6..7] fps, [8..15] relogio da camera em ms). Esse relogio
 * e regular (ex.: 80 ms entre quadros), mas pelo Wi-Fi os quadros chegam em rajadas.
 * Por isso o cabecalho e removido e os quadros vao ao ffmpeg em FLV com o tempo da camera.
 * Assim o video sai fluido, sem quadros "colados" que o navegador descartaria.
 * Sem cabecalho valido, usa a hora de chegada.
 *
 * Configuracao (variaveis de ambiente, normalmente vindas do arquivo .env):
 *   V380_ADDR           IP da camera                   (obrigatorio)
 *   V380_ID             ID da camera                   (obrigatorio)
 *   V380_PORT           porta                          (padrao 8800)
 *   V380_USER           usuario                        (padrao admin)
 *   V380_PASSWORD       senha (ou use V380_PASSWORD_FILE)
 *   V380_PASSWORD_FILE  arquivo com a senha            (padrao: camera.pass ao lado deste script)
 *   V380_LOW_RES        1 = resolucao baixa            (padrao 0)
 *   V380_TRANSCODE      1 = recodifica (fps fixo); 0 = repassa o video original (padrao 0)
 *   V380_FPS            fps de saida quando V380_TRANSCODE=1 (padrao 10)
 *   FFMPEG_BIN          caminho do ffmpeg              (padrao: ..\bin\ffmpeg.exe)
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const env = process.env;
const args = process.argv.slice(2);
const RAW = args.includes('--raw');
const OUTPUT_URL = args.find((a) => !a.startsWith('--'));

const CFG = {
  addr: env.V380_ADDR,
  id: env.V380_ID,
  port: parseInt(env.V380_PORT || '8800', 10),
  user: env.V380_USER || 'admin',
  lowRes: env.V380_LOW_RES === '1',
  fps: parseInt(env.V380_FPS || '10', 10),
  transcode: env.V380_TRANSCODE === '1',
  ffmpeg: env.FFMPEG_BIN || path.join(__dirname, '..', 'bin', 'ffmpeg.exe'),
  timeoutMs: 5000,       // login e abertura do stream
  // durante o video: espera ate 15 s por dados (Wi-Fi da camera "some" alguns segundos;
  // com 5 s a ponte refazia o login a cada soluco). O go2rtc tolera ~20 s sem dados da ponte.
  streamTimeoutMs: 15000,
  retryDelayMs: 2000,
};

function log(msg) {
  // stderr: o go2rtc captura e mostra nos logs dele
  process.stderr.write(`[v380] ${msg}\n`);
}

function fail(msg) {
  log(msg);
  process.exit(2);
}

function readPassword() {
  if (env.V380_PASSWORD) return env.V380_PASSWORD;
  const file = env.V380_PASSWORD_FILE
    ? path.resolve(path.join(__dirname, '..'), env.V380_PASSWORD_FILE)
    : path.join(__dirname, 'camera.pass');
  try {
    // igual ao --password-stdin original: remove apenas a quebra de linha final
    return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  } catch (e) {
    fail(`Nao foi possivel ler a senha em ${file}: ${e.message}`);
  }
}

// ---------------------------------------------------------------- protocolo

const STATIC_KEY = Buffer.from('macrovideo+*#!^@', 'latin1');
const PRINTABLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz1234567890!@#$%^&*()_+-=';

function aesEcb(key, data) {
  const c = crypto.createCipheriv('aes-128-ecb', key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

// GeneratePassword(): chave aleatoria (16) + AES(randomKey, AES(staticKey, senha com zero-padding))
function encodePassword(password) {
  const pw = Buffer.from(password, 'utf8');
  if (pw.length > 15) fail('Senha excede o limite do protocolo (15 bytes)');
  const padded = Buffer.alloc(16);
  pw.copy(padded);
  let randomKey = '';
  for (let i = 0; i < 16; i++) randomKey += PRINTABLE[crypto.randomInt(PRINTABLE.length)];
  const rk = Buffer.from(randomKey, 'latin1');
  return Buffer.concat([rk, aesEcb(rk, aesEcb(STATIC_KEY, padded))]); // 32 bytes
}

/** Leitor com buffer sobre um socket TCP: read(n) exato, com timeout. */
class SocketReader {
  constructor(sock) {
    this.sock = sock;
    this.chunks = [];
    this.headOff = 0; // bytes ja consumidos do primeiro chunk
    this.length = 0;
    this.waiter = null;
    this.error = null;
    sock.on('data', (d) => {
      this.chunks.push(d);
      this.length += d.length;
      this._wake();
    });
    sock.on('error', (e) => { this.error = e; this._wake(); });
    sock.on('close', () => { if (!this.error) this.error = new Error('Conexao fechada pela camera'); this._wake(); });
  }

  _wake() {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  // Copia exatamente n bytes, atravessando chunks sem reconcatenar o buffer inteiro
  // (cada byte e copiado uma unica vez).
  _take(n) {
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const head = this.chunks[0];
      const k = Math.min(head.length - this.headOff, n - filled);
      head.copy(out, filled, this.headOff, this.headOff + k);
      filled += k;
      this.headOff += k;
      if (this.headOff >= head.length) {
        this.chunks.shift();
        this.headOff = 0;
      }
    }
    this.length -= n;
    return out;
  }

  /** Espera ate ter pelo menos `min` bytes; devolve ate `max` bytes. */
  async read(min, max = min, timeoutMs = CFG.timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.length < min) {
      if (this.error) throw this.error;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('Tempo esgotado aguardando a camera');
      await new Promise((resolve) => {
        const t = setTimeout(() => { this.waiter = null; resolve(); }, left);
        this.waiter = () => { clearTimeout(t); resolve(); };
      });
    }
    return this._take(Math.min(this.length, max));
  }
}

function connect(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const t = setTimeout(() => { sock.destroy(); reject(new Error(`Sem resposta de ${host}:${port}`)); }, CFG.timeoutMs);
    sock.once('connect', () => { clearTimeout(t); sock.setNoDelay(true); resolve(sock); });
    sock.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Faz login e devolve o authTicket. */
async function login(password) {
  const sock = await connect(CFG.addr, CFG.port);
  try {
    const rd = new SocketReader(sock);
    const req = Buffer.alloc(256);
    req.writeInt32LE(1167, 0);              // NEW_USERVERIFY
    req.writeUInt32LE(1022, 4);             // unknown1
    req.writeUInt8(2, 8);                   // unknown2
    req.writeUInt32LE(1, 9);                // unknown3
    req.writeUInt32LE(Number(CFG.id) >>> 0, 13); // deviceId
    Buffer.from(CFG.user, 'utf8').copy(req, 49, 0, 32); // username[32] @49
    encodePassword(password).copy(req, 81);  // password[32] @81
    sock.write(req);

    const resp = await rd.read(17, 256);
    const command = resp.readInt32LE(0);
    const result = resp.readInt32LE(4);
    if (command === 1168) {
      if (result === 1011) fail('Usuario invalido');
      if (result === 1012) fail('Senha invalida');
      if (result === 1018) fail('ID de dispositivo invalido');
    }
    return resp.readUInt32LE(13);
  } finally {
    sock.destroy();
  }
}

/**
 * Abre o stream e chama onFrame(buffer, isKeyframe) para cada frame H.264 completo e
 * onGap() quando um quadro se perde (o seguinte so serve a partir de um I-frame).
 * Retorna (rejeita) quando a conexao cai.
 */
async function stream(authTicket, onFrame, onGap = () => {}) {
  const sock = await connect(CFG.addr, CFG.port);
  try {
    const rd = new SocketReader(sock);

    let req = Buffer.alloc(256);
    req.writeInt32LE(301, 0);                     // stream login
    req.writeUInt32LE(Number(CFG.id) >>> 0, 4);   // deviceId
    req.writeUInt32LE(0, 8);                      // unknown1
    req.writeUInt16LE(20, 12);                    // requestFps
    req.writeUInt32LE(authTicket, 14);            // authTicket
    req.writeUInt32LE(4096 + 1, 22);              // unknown4
    req.writeUInt32LE(CFG.lowRes ? 0 : 1, 26);    // resolution
    sock.write(req);

    let resp = await rd.read(16, 412);
    // a resposta tem 412 bytes; se chegou partida em pacotes TCP, completa (senao o resto
    // seria lido como pacote de video: "Comando desconhecido" e reconexao)
    if (resp.length < 412) {
      try { resp = Buffer.concat([resp, await rd.read(412 - resp.length, 412 - resp.length, 1500)]); } catch { /* resposta curta */ }
    }
    const cmd = resp.readInt32LE(0);
    const v21 = resp.readInt32LE(4);
    if (cmd !== 401) throw new Error(`Resposta de login do stream: esperado 401, recebido ${cmd}`);
    if (v21 === -11 || v21 === -12) {
      log(`Resposta de login do stream: ${v21} (nao suportado), continuando`);
    } else if (v21 !== 402 && v21 !== 1001) {
      throw new Error(`Resposta de login do stream nao suportada: ${v21}`);
    }
    if (resp.length >= 18) {
      const fps = resp.readUInt16LE(8);
      const w = resp.length >= 14 ? resp.readUInt32LE(10) : 0;
      const h = resp.length >= 18 ? resp.readUInt32LE(14) : 0;
      log(`Stream aceito: ${w}x${h} @ ${fps} fps`);
    }

    // stream start: o original reenviava o buffer de 412 bytes com os 8 primeiros sobrescritos
    req = Buffer.alloc(412);
    resp.copy(req);
    req.writeInt32LE(303, 0);
    req.writeInt32LE(v21, 4);
    sock.write(req);

    // quadro em montagem: pedacos 0..total-1, todos do mesmo tipo, em sequencia
    let frame = [];
    let fType = -1;
    let fTotal = 0;
    let lastVideoAt = Date.now();
    for (;;) {
      // a camera pode ficar mandando so "sem dados"/audio: sem video por 15 s, reconecta
      if (Date.now() - lastVideoAt > CFG.streamTimeoutMs) throw new Error('Sem video da camera ha 15 s');
      const hdr = await rd.read(12, 12, CFG.streamTimeoutMs);
      switch (hdr[0]) {
        case 0x7f: {
          const type = hdr[1];
          const total = hdr.readUInt16LE(3);
          const cur = hdr.readUInt16LE(5); // indice do pedaco, de 0 a total-1
          const len = hdr.readUInt16LE(7);
          if (len > 500 || !total || cur >= total) throw new Error('Pacote invalido (sanity check)');
          const payload = len ? await rd.read(len, len, CFG.streamTimeoutMs) : Buffer.alloc(0);
          if (type === 0x00 || type === 0x01) { // 0x00 = I-frame, 0x01 = P-frame
            if (cur === 0) {
              if (frame.length) onGap(); // quadro anterior ficou incompleto
              frame = [];
              fType = type;
              fTotal = total;
            }
            if (cur !== frame.length || type !== fType || total !== fTotal) {
              // pedaco fora de sequencia: o quadro estragaria a imagem ate o proximo I-frame
              if (frame.length || cur !== 0) onGap();
              frame = [];
              fType = -1;
              break;
            }
            frame.push(payload);
            if (cur === total - 1) {
              onFrame(Buffer.concat(frame), type === 0x00);
              frame = [];
              fType = -1;
              lastVideoAt = Date.now();
            }
          }
          // 0x16 = audio ADPCM: ignorado (a saida e somente video)
          break;
        }
        case 0x1f: // desconhecido, sem payload
          break;
        case 0x6f: // sem dados no momento
          if (!rd.length) await sleep(20);
          break;
        default:
          throw new Error(`Comando desconhecido 0x${hdr[0].toString(16)}`);
      }
    }
  } finally {
    sock.destroy();
  }
}

// ---------------------------------------------------------------- quadros e tempo

/**
 * Separa o cabecalho de 16 bytes da V380 do H.264 (Annex B).
 * Devolve { data, camMs }: camMs = relogio da camera em ms, ou null se nao houver cabecalho.
 */
function splitV380Frame(buf) {
  if (buf.length > 20 && buf.readUInt32BE(16) === 1) {
    return { data: buf.subarray(16), camMs: buf.readUIntLE(8, 6) };
  }
  return { data: buf, camMs: null };
}

/**
 * Tempo de saida (ms, sempre crescente). Segue o relogio da camera; se ele faltar ou pular
 * (volta no tempo, salto > 5 s, reconexao), anda pela hora real decorrida.
 */
class FrameClock {
  constructor() { this.out = -1; this.cam = null; this.wall = 0; }
  next(camMs) {
    const now = performance.now(); // monotonic: ajuste de hora do Windows nao provoca salto

    let ts = 0;
    if (this.out >= 0) {
      let d = camMs != null && this.cam != null ? camMs - this.cam : NaN;
      if (!(d > 0 && d <= 5000)) d = Math.max(1, now - this.wall);
      ts = this.out + d;
    }
    this.out = ts;
    this.cam = camMs;
    this.wall = now;
    return ts;
  }
}

const START_CODE = Buffer.from([0, 0, 1]);
/** NAL units de um quadro H.264 Annex B (sem os codigos de inicio). */
function splitNals(buf) {
  const out = [];
  let pos = buf.indexOf(START_CODE);
  while (pos >= 0) {
    const start = pos + 3;
    const next = buf.indexOf(START_CODE, start);
    let end = next < 0 ? buf.length : next;
    if (next >= 0 && end > start && buf[end - 1] === 0) end--; // codigo de inicio de 4 bytes
    if (end > start) out.push(buf.subarray(start, end));
    pos = next;
  }
  return out;
}

// FLV minimo (so video H.264): leva o tempo de cada quadro ate o ffmpeg.
const FLV_HEADER = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x01, 0, 0, 0, 9, 0, 0, 0, 0]);
function flvTag(ts, body) {
  const tag = Buffer.alloc(11 + body.length + 4);
  tag[0] = 9; // video
  tag.writeUIntBE(body.length, 1, 3);
  tag.writeUIntBE(ts & 0xffffff, 4, 3);
  tag[7] = (ts >>> 24) & 0xff;
  body.copy(tag, 11);
  tag.writeUInt32BE(11 + body.length, 11 + body.length);
  return tag;
}
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }

class FlvWriter {
  constructor(out) { this.out = out; this.config = null; out.write(FLV_HEADER); }
  /** Escreve um quadro Annex B com o tempo ts (ms). */
  write(annexB, key, ts) {
    const nals = splitNals(annexB);
    if (!nals.length) return;
    const sps = nals.find((n) => (n[0] & 0x1f) === 7);
    const pps = nals.find((n) => (n[0] & 0x1f) === 8);
    if (sps && pps && sps.length >= 4) {
      const config = Buffer.concat([Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1]), u16(sps.length), sps,
        Buffer.from([1]), u16(pps.length), pps]);
      // configuracao do H.264 (AVCDecoderConfigurationRecord): no inicio e se mudar
      if (!this.config || !this.config.equals(config)) {
        this.config = config;
        this.out.write(flvTag(ts, Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), config])));
      }
    }
    if (!this.config) return; // ainda sem SPS/PPS: o decodificador nao saberia ler
    const parts = [Buffer.from([key ? 0x17 : 0x27, 1, 0, 0, 0])];
    for (const n of nals) parts.push(Buffer.from([n.length >>> 24, (n.length >>> 16) & 0xff, (n.length >>> 8) & 0xff, n.length & 0xff]), n);
    this.out.write(flvTag(ts, Buffer.concat(parts)));
  }
}

// ---------------------------------------------------------------- saida

function startFfmpeg(outputUrl) {
  // Entrada em FLV com o tempo de cada quadro (relogio da camera; ver FrameClock).
  const input = [
    '-hide_banner', '-loglevel', 'warning',
    '-fflags', '+nobuffer', '-probesize', '65536', '-analyzeduration', '500000',
    '-f', 'flv', '-i', 'pipe:0',
    '-map', '0:v:0',
  ];
  // V380_TRANSCODE=0 (padrao): repassa o video original da camera (melhor qualidade, sem CPU).
  // V380_TRANSCODE=1: recodifica como o run.sh original (fps fixo, GOP curto).
  const video = CFG.transcode
    ? ['-vf', `fps=${CFG.fps}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-profile:v', 'main', '-pix_fmt', 'yuv420p',
      '-r', String(CFG.fps), '-g', String(CFG.fps * 2), '-keyint_min', String(CFG.fps * 2), '-sc_threshold', '0']
    : ['-c:v', 'copy'];
  const ff = spawn(CFG.ffmpeg, [...input, ...video, '-an', '-f', 'rtsp', outputUrl],
    { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true });
  ff.on('exit', (code) => {
    log(`ffmpeg encerrou (codigo ${code}); saindo`);
    process.exit(1);
  });
  ff.stdin.on('error', () => {}); // tratado pelo 'exit'
  return ff.stdin;
}

async function main() {
  if (!CFG.addr || !CFG.id) fail('Defina V380_ADDR e V380_ID (arquivo .env)');
  if (!RAW && !OUTPUT_URL) fail('Uso: node v380-bridge.js <rtsp://saida> | --raw');
  const password = readPassword();

  const out = RAW ? process.stdout : startFfmpeg(OUTPUT_URL);
  out.on('error', () => process.exit(1));
  const flv = RAW ? null : new FlvWriter(out);
  const clock = new FrameClock();
  let clockKind = '';

  let waitingKeyframe = true;
  let frames = 0;
  let gaps = 0;
  let lastReport = Date.now();
  const onGap = () => { gaps++; waitingKeyframe = true; };

  const onFrame = (buf, key) => {
    if (waitingKeyframe) {
      if (!key) return;
      waitingKeyframe = false;
    }
    // Se o consumidor travar, descarta ate o proximo I-frame em vez de acumular memoria
    if (out.writableLength > 8 * 1024 * 1024) {
      waitingKeyframe = true;
      return;
    }
    const { data, camMs } = splitV380Frame(buf);
    const kind = camMs != null ? 'relogio da camera' : 'hora de chegada (camera sem cabecalho)';
    if (kind !== clockKind) { clockKind = kind; log(`Tempo dos quadros: ${kind}`); }
    if (RAW) {
      out.write(data);
    } else {
      const ts = clock.next(camMs);
      // FLV guarda o tempo em 32 bits (~49 dias): perto disso, reinicia a ponte (o go2rtc reabre)
      if (ts > 20 * 86400e3) { log('20 dias sem reiniciar: reiniciando a ponte'); process.exit(0); }
      flv.write(data, key, ts);
    }
    frames++;
    const now = Date.now();
    if (now - lastReport >= 60000) {
      log(`${(frames * 1000 / (now - lastReport)).toFixed(1)} fps recebidos da camera${gaps ? `; ${gaps} quadro(s) perdido(s)` : ''}`);
      frames = 0;
      gaps = 0;
      lastReport = now;
    }
  };

  for (;;) {
    try {
      log(`Conectando em ${CFG.addr}:${CFG.port} (id ${CFG.id})`);
      const ticket = await login(password);
      await stream(ticket, onFrame, onGap);
    } catch (e) {
      log(`Stream interrompido: ${e.message}`);
    }
    waitingKeyframe = true;
    await sleep(CFG.retryDelayMs);
  }
}

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
main();
