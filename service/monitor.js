'use strict';
/*
 * Monitor de cameras (roda dentro do launcher.js, no servico).
 *
 * A cada `intervalo_minutos` (config\monitor.json):
 *   1. confere se cada camera esta transmitindo (ffprobe no RTSP interno do go2rtc)
 *   2. das que funcionam, aprende o MAC (para reconhece-las se o IP mudar)
 *   3. das que falharam, procura na rede se mudaram de IP:
 *        a) descoberta V380 (broadcast; responde com MAC, IP e ID)
 *        b) MAC conhecido na tabela ARP (apos varrer a rede)
 *        c) sem MAC conhecido: testa a URL da camera nos aparelhos com a porta RTSP aberta
 *   4. se achou em outro IP: atualiza o .env (backup em .env.anterior) e reinicia o go2rtc
 *
 * Resultado: logs\monitor-status.txt (resumo) e config\monitor-estado.json (MACs aprendidos).
 * Verificacao imediata: criar o arquivo config\verificar-agora (Gerenciar.cmd faz isso).
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const { execFile, spawn } = require('child_process');
const { writeFileAtomic } = require('./util');

// usuario:senha@ vai ate o ULTIMO @ antes da barra (igual ao ffmpeg): senha com "@" nao quebra o IP
const URL_HOST = /^([a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?)(\[[^\]]+\]|[^:/?#@]+)/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** IP/host contido numa URL (rtsp://user:pass@IP:porta/...) ou valor que ja e um IP. */
function hostOf(value) {
  const m = URL_HOST.exec(value);
  return m ? m[2] : String(value).trim();
}

/** Troca so o host da URL (ou o valor inteiro, se for um IP). */
function withHost(value, ip) {
  return URL_HOST.test(value) ? value.replace(URL_HOST, (_, pre) => pre + ip) : ip;
}

function normMac(mac) {
  return String(mac || '').trim().toLowerCase().replace(/:/g, '-');
}

/** Remove URLs (com senha) de mensagens de erro. */
function maskSecrets(text) {
  return String(text || '').replace(/[a-z]+:\/\/[^\s'"]+/gi, '<url>').replace(/password=[^_\s&]+/gi, 'password=***');
}

function nowStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function createMonitor({ root, log, getEnv, isRunning, applyEnv, getGeneration = () => 0, restartGo2rtc = null }) {
  const CONFIG_FILE = path.join(root, 'config', 'monitor.json');
  const STATE_FILE = path.join(root, 'config', 'monitor-estado.json');
  const TRIGGER_FILE = path.join(root, 'config', 'verificar-agora');
  const STATUS_FILE = path.join(root, 'logs', 'monitor-status.txt');
  const FFPROBE = path.join(root, 'bin', 'ffprobe.exe');
  const FFMPEG = path.join(root, 'bin', 'ffmpeg.exe');
  const PANEL_FILE = path.join(root, 'www', 'status.json');
  const ARP = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ARP.EXE');
  const RTSP_LOCAL = 'rtsp://127.0.0.1:8554/';

  let lastGoodConfig = { intervalo_minutos: 60, primeira_verificacao_minutos: 3, cameras: [] };
  let timer = null;
  let nextAt = 0;
  let checking = false;
  let lastAutoRestart = 0; // reinicio do go2rtc pedido pelo monitor (no maximo 1 a cada 6 h)
  const URL_TRIES = 3; // rodadas testando a URL (com senha) em outros aparelhos antes de parar

  const mlog = (msg) => log(`[monitor] ${msg}`);

  // ---------------------------------------------------------------- arquivos

  function loadConfig() {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (!Array.isArray(cfg.cameras)) throw new Error('campo "cameras" ausente');
      cfg.intervalo_minutos = Math.max(5, Number(cfg.intervalo_minutos) || 60);
      cfg.primeira_verificacao_minutos = Math.max(1, Number(cfg.primeira_verificacao_minutos) || 3);
      lastGoodConfig = cfg;
    } catch (e) {
      mlog(`ERRO lendo ${CONFIG_FILE}: ${e.message} (usando a ultima configuracao valida)`);
    }
    return lastGoodConfig;
  }

  function loadState() {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (s && typeof s.cameras === 'object') return s;
    } catch { /* primeiro uso */ }
    return { cameras: {} };
  }

  function writeJson(file, data) {
    writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n');
  }

  function writeStatus(cfg, state) {
    const lines = [
      `Ultima verificacao: ${state.ultimaVerificacao || '-'}    Proxima: ${nextAt ? nowStr(new Date(nextAt)) : '-'}`,
      '',
    ];
    for (const cam of cfg.cameras) {
      const st = state.cameras[cam.id] || {};
      const ok = st.status === 'ok';
      const detail = ok ? (st.info || '') : (st.erro || '');
      lines.push(`${cam.id.padEnd(20)} ${(ok ? 'OK' : 'FALHA').padEnd(6)} ${(st.ip || '-').padEnd(16)} ${detail}`);
      if (st.mudanca) lines.push(`${''.padEnd(28)}${st.mudanca}`);
      if (!ok && st.ultimoOk) lines.push(`${''.padEnd(28)}ultima vez OK: ${st.ultimoOk}`);
    }
    try {
      fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
      writeFileAtomic(STATUS_FILE, lines.join('\r\n') + '\r\n');
    } catch (e) {
      mlog(`nao foi possivel gravar ${STATUS_FILE}: ${e.message}`);
    }
  }

  /**
   * Ordem do painel: cameras OK primeiro (maior nota antes), sem dados no meio,
   * com falha por ultimo. Publicado em www\status.json (sem IPs/senhas) para o painel.
   */
  function ranking(cfg, state) {
    const group = (c) => {
      const st = state.cameras[c.id] || {};
      return st.status === 'ok' ? 0 : st.status ? 2 : 1;
    };
    const nota = (c) => Number((state.cameras[c.id] || {}).nota) || 0;
    return cfg.cameras
      .map((c, i) => ({ c, i }))
      .sort((a, b) => group(a.c) - group(b.c) || nota(b.c) - nota(a.c) || a.i - b.i)
      .map((x) => x.c.id);
  }

  function writePanelStatus(cfg, state) {
    const cameras = {};
    for (const cam of cfg.cameras) {
      const st = state.cameras[cam.id] || {};
      cameras[cam.id] = {
        status: st.status || 'desconhecido',
        nota: st.nota != null ? st.nota : null,
        fps: st.fps != null ? st.fps : null,
        abertura_s: st.abertura != null ? st.abertura : null,
        resolucao: st.resolucao || null,
      };
    }
    try {
      writeJson(PANEL_FILE, { atualizado: state.ultimaVerificacao || null, ordem: ranking(cfg, state), cameras });
    } catch (e) {
      mlog(`nao foi possivel gravar ${PANEL_FILE}: ${e.message}`);
    }
  }

  // ---------------------------------------------------------------- testes

  /**
   * Mede a camera pelo go2rtc (o mesmo caminho do painel): tempo ate o 1o quadro,
   * quadros por segundo reais (por ~8 s) e resolucao.
   */
  function measure(id, timeoutSec = 90) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const ff = spawn(FFMPEG, ['-hide_banner', '-nostats', '-loglevel', 'info', '-rtsp_transport', 'tcp',
        '-timeout', String(timeoutSec * 1e6), '-i', RTSP_LOCAL + encodeURIComponent(id),
        '-map', '0:v:0', '-an', '-f', 'null', '-', '-progress', 'pipe:1'], { windowsHide: true });
      let firstAt = 0;
      let firstFrames = 0;
      let frames = 0;
      let res = '';
      let stderr = '';
      let done = false;
      let sampleTimer = null;
      const result = () => {
        const secs = (Date.now() - firstAt) / 1000;
        const fps = secs >= 1 ? (frames - firstFrames) / secs : 0;
        return {
          ok: true,
          abertura: Math.round((firstAt - t0) / 100) / 10,
          fps: Math.round(fps * 10) / 10,
          resolucao: res,
        };
      };
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(hardTimer);
        clearTimeout(sampleTimer);
        try { ff.kill(); } catch { /* ja saiu */ }
        resolve(r);
      };
      const failure = () => ({ ok: false, error: errorText(stderr) || `sem video em ${timeoutSec}s` });
      const hardTimer = setTimeout(() => finish(firstAt ? result() : failure()), (timeoutSec + 10) * 1000);
      let rest = '';
      ff.stdout.on('data', (d) => {
        const lines = (rest + d.toString()).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
          const m = /^frame=(\d+)/.exec(line);
          if (!m) continue;
          frames = Number(m[1]);
          if (!firstAt && frames > 0) {
            firstAt = Date.now();
            firstFrames = frames;
            sampleTimer = setTimeout(() => finish(result()), 8000);
          }
        }
      });
      ff.stderr.on('data', (d) => {
        stderr = (stderr + d.toString()).slice(-20000);
        if (!res) {
          const m = /Stream #0:\d+.*?: Video: .*?, (\d{2,5})x(\d{2,5})[,\s[]/.exec(stderr);
          if (m) res = `${m[1]}x${m[2]}`;
        }
      });
      ff.on('error', (e) => finish({ ok: false, error: e.message }));
      ff.on('exit', () => finish(firstAt ? result() : failure()));
    });
  }

  function errorText(stderr) {
    if (/401 \(?Unauthorized/i.test(stderr)) return 'senha/usuario recusados pela camera (401)';
    if (/404 \(?Not Found/i.test(stderr)) return 'sem video (404)';
    const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim())
      .filter((l) => /error|failed|invalid|timed out|refused|unreachable/i.test(l));
    // "error while decoding"/"concealing" = pedaco de imagem corrompido (Wi-Fi), nao o motivo da
    // falha; so vale se nao houver outra explicacao
    const decode = /error while decoding|concealing|corrupt|decode_slice|non-existing PPS|no frame!/i;
    const real = lines.filter((l) => !decode.test(l));
    if (real.length) return maskSecrets(real.pop());
    return lines.length ? 'imagem corrompida no caminho (sinal ruim); nenhum quadro completo a tempo' : '';
  }

  /** Nota 0-100: metade fluidez (fps, ate 15 conta como ideal), metade rapidez para abrir (20 s ou mais = 0). */
  function score(m) {
    if (!m.ok) return 0;
    const fluidez = Math.min(m.fps, 15) / 15;
    const rapidez = 1 - Math.min(m.abertura, 20) / 20;
    return Math.round((fluidez * 50 + rapidez * 50) * 10) / 10;
  }

  function describe(m) {
    return `${m.resolucao || '?'} ${m.fps} fps, imagem em ${m.abertura}s (nota ${score(m)})`;
  }

  /** Atualiza estado de uma camera que transmitiu; a nota e suavizada para a ordem nao oscilar. */
  function recordOk(st, ip, m) {
    const s = score(m);
    st.nota = st.nota != null && st.status === 'ok' ? Math.round((st.nota * 0.6 + s * 0.4) * 10) / 10 : s;
    Object.assign(st, {
      ip, status: 'ok', info: describe(m), erro: '', ultimoOk: nowStr(),
      fps: m.fps, abertura: m.abertura, resolucao: m.resolucao,
    });
  }

  /** ffprobe: a URL entrega video? */
  function probe(url, timeoutSec) {
    return new Promise((resolve) => {
      const args = ['-hide_banner', '-v', 'error', '-rtsp_transport', 'tcp', '-timeout', String(timeoutSec * 1e6),
        '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', url];
      execFile(FFPROBE, args, { timeout: (timeoutSec + 20) * 1000, windowsHide: true }, (err, stdout, stderr) => {
        const m = /^(\w+),(\d+),(\d+)/m.exec(stdout || '');
        if (m && Number(m[2]) > 0) return resolve({ ok: true, info: `${m[1]} ${m[2]}x${m[3]}` });
        let msg = (stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';
        if (!msg && err) msg = err.killed ? 'tempo esgotado' : err.message;
        if (/401 \(?Unauthorized/i.test(stderr)) msg = 'senha/usuario recusados pela camera (401)';
        else if (/404 \(?Not Found/i.test(stderr)) msg = 'sem video (404)';
        resolve({ ok: false, error: maskSecrets(msg || 'sem video') });
      });
    });
  }

  function tcpProbeOnce(ip, port, ms) {
    return new Promise((resolve) => {
      const s = net.connect({ host: ip, port });
      const done = (r) => { clearTimeout(t); s.destroy(); resolve(r); };
      const t = setTimeout(() => done('none'), ms);
      s.once('connect', () => done('open'));
      s.once('error', (e) => done(e.code === 'ECONNREFUSED' ? 'closed' : 'none'));
    });
  }

  /** Porta aberta? Tenta 2 vezes: camera com Wi-Fi ruim perde o 1o pacote com frequencia. */
  async function tcpProbe(ip, port, ms = 800) {
    const r = await tcpProbeOnce(ip, port, ms);
    return r === 'none' ? tcpProbeOnce(ip, port, ms) : r;
  }

  /** IP valido da rede local (resposta de descoberta pode vir de qualquer aparelho). */
  function isLocalLanIp(ip) {
    if (!net.isIPv4(String(ip || ''))) return false;
    return localSubnets().has(String(ip).split('.').slice(0, 3).join('.'));
  }

  /** /24 das placas de rede locais (ignora Tailscale e enderecos /32). */
  function localSubnets() {
    const nets = new Map();
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        const prefix = a.netmask.split('.').reduce((n, o) => n + ((+o).toString(2).match(/1/g) || []).length, 0);
        const [o1, o2] = a.address.split('.').map(Number);
        if (prefix > 30 || prefix < 16) continue;
        if (o1 === 169 && o2 === 254) continue;
        if (o1 === 100 && o2 >= 64 && o2 <= 127) continue; // Tailscale (CGNAT)
        nets.set(a.address.split('.').slice(0, 3).join('.'), a.address);
      }
    }
    return nets; // base "192.168.1" -> IP local
  }

  /** Varre as /24 locais nas portas de camera; isso tambem atualiza a tabela ARP. */
  async function scanNetwork(ports) {
    const result = new Map();
    const targets = [];
    for (const [base, own] of localSubnets()) {
      for (let i = 1; i < 255; i++) {
        const ip = `${base}.${i}`;
        if (ip !== own) targets.push(ip);
      }
    }
    let idx = 0;
    await Promise.all(Array.from({ length: 64 }, async () => {
      while (idx < targets.length) {
        const ip = targets[idx++];
        const res = await Promise.all(ports.map((p) => tcpProbe(ip, p)));
        const map = {};
        ports.forEach((p, i) => { map[p] = res[i]; });
        const alive = res.some((r) => r !== 'none');
        if (alive) result.set(ip, { ports: map, alive });
      }
    }));
    return result;
  }

  function arpTable() {
    return new Promise((resolve) => {
      execFile(ARP, ['-a'], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
        const map = new Map();
        for (const m of String(stdout || '').matchAll(/(\d+\.\d+\.\d+\.\d+)\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})/gi)) {
          const mac = normMac(m[2]);
          if (mac === 'ff-ff-ff-ff-ff-ff' || mac.startsWith('01-00-5e')) continue;
          map.set(m[1], mac);
        }
        resolve(map);
      });
    });
  }

  /** Descoberta nativa das cameras V380 (e compativeis): broadcast UDP 10008 -> respostas em 10009. */
  function v380Discover(ms = 2500) {
    return new Promise((resolve) => {
      const found = new Map();
      let sock;
      try {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      } catch { return resolve([]); }
      sock.on('message', (msg) => {
        const v = msg.toString('latin1').split('^');
        if (v[0] !== 'NVDEVRESULT' || v.length < 13) return;
        found.set(v[2], { mac: normMac(v[2]), ip: v[3], id: v[12] });
      });
      sock.on('error', () => { try { sock.close(); } catch { /* */ } resolve([...found.values()]); });
      sock.bind(10009, () => {
        try {
          sock.setBroadcast(true);
          for (let i = 0; i < 3; i++) setTimeout(() => sock.send('NVDEVSEARCH^100', 10008, '255.255.255.255', () => {}), i * 300);
        } catch { /* */ }
      });
      setTimeout(() => { try { sock.close(); } catch { /* */ } resolve([...found.values()]); }, ms);
    });
  }

  // ---------------------------------------------------------------- verificacao

  /** MAC -> cameras que o tem (config ou aprendido). MAC de mais de uma camera nao identifica ninguem. */
  function macOwners(cfg, state) {
    const owners = new Map();
    for (const cam of cfg.cameras) {
      const m = normMac(cam.mac) || (state.cameras[cam.id] || {}).mac;
      if (!m) continue;
      if (!owners.has(m)) owners.set(m, new Set());
      owners.get(m).add(cam.id);
    }
    return { owners, unique: (mac) => { const s = owners.get(mac); return s && s.size === 1 ? [...s][0] : null; } };
  }

  async function runCheck(reason) {
    if (checking) return;
    checking = true;
    const cfg = loadConfig();
    const state = loadState();
    let deferred = false;
    try {
      if (!isRunning()) {
        mlog('go2rtc parado; verificacao adiada por 2 min');
        deferred = true;
        return;
      }
      const env = getEnv();
      mlog(`verificando ${cfg.cameras.length} cameras (${reason})`);

      // 1) cada camera transmite, e com que desempenho? (pelo go2rtc, igual ao painel)
      //    Se o go2rtc reiniciar no meio (troca de IP, preload), a medicao nao vale: mede de novo.
      const measureAll = () => Promise.all(cfg.cameras.map(async (cam) => {
        const value = env[cam.env];
        if (!value) return { cam, ok: false, error: `variavel ${cam.env} nao existe no .env` };
        const m = await measure(cam.id);
        return { cam, value, ip: hostOf(value), m, ...m };
      }));
      let results;
      for (let attempt = 1; ; attempt++) {
        const gen = getGeneration();
        results = await measureAll();
        if (isRunning() && getGeneration() === gen) break;
        if (attempt >= 3) {
          mlog('go2rtc reiniciou durante as medicoes; verificacao adiada por 2 min');
          deferred = true;
          return;
        }
        mlog('go2rtc reiniciou durante a medicao; medindo de novo em 30s');
        await sleep(30000);
      }

      let arp = await arpTable();

      // identidade: se o IP de uma camera agora responde com o MAC de OUTRA camera conhecida,
      // ela nao e mais aquela camera (troca de IPs pelo DHCP): trata como falha e procura pelo MAC.
      // (MAC compartilhado por varias cameras -- repetidor Wi-Fi, gravador -- nao conta.)
      const known = macOwners(cfg, state);
      for (const r of results.filter((x) => x.ok)) {
        const nowMac = arp.get(r.ip);
        const owner = nowMac && known.unique(nowMac);
        if (owner && owner !== r.cam.id) {
          Object.assign(r, { ok: false, error: `o IP ${r.ip} agora e da camera ${owner} (MAC ${nowMac})` });
          mlog(`${r.cam.id}: ${r.error}; procurando a camera certa`);
        }
      }

      const failed = results.filter((r) => !r.ok && r.value);
      let scan = new Map();
      let disc = [];
      if (failed.length) {
        mlog(`sem transmissao: ${failed.map((r) => r.cam.id).join(', ')}; procurando na rede`);
        const ports = [...new Set([554, 8800, ...cfg.cameras.map((c) => Number(c.porta) || 554)])];
        [disc, scan] = await Promise.all([v380Discover(), scanNetwork(ports)]);
        arp = await arpTable();
      }

      // 2) aprende a identidade das que funcionam
      for (const r of results.filter((x) => x.ok)) {
        const st = state.cameras[r.cam.id] = state.cameras[r.cam.id] || {};
        const mac = arp.get(r.ip);
        const others = mac ? [...(known.owners.get(mac) || [])].filter((id) => id !== r.cam.id) : [];
        if (mac && others.length) {
          // mesmo MAC de outra camera (repetidor/gravador): nao serve para reconhece-la
          if (st.mac === mac) delete st.mac;
        } else if (mac) {
          if (st.mac && st.mac !== mac) mlog(`${r.cam.id}: MAC em ${r.ip} mudou (${st.mac} -> ${mac}); atualizado`);
          st.mac = mac;
        }
        st.sondagens = 0;
        recordOk(st, r.ip, r.m);
        mlog(`${r.cam.id}: ${st.info}`);
      }

      // 3) procura as que falharam
      const okIps = new Set(results.filter((r) => r.ok).map((r) => r.ip));
      const owners = macOwners(cfg, state);
      const changes = [];
      const claimed = new Set(); // IPs ja atribuidos nesta rodada
      const stuck = []; // respondem direto mas nao pelo go2rtc, 2 verificacoes seguidas

      for (const r of results.filter((x) => !x.ok)) {
        const cam = r.cam;
        const st = state.cameras[cam.id] = state.cameras[cam.id] || {};
        const wasGoStuck = /falha no go2rtc/.test(st.erro || '');
        Object.assign(st, { status: 'falha', ip: r.ip || st.ip, mudanca: '', nota: 0, fps: null, abertura: null });
        if (!r.value) { st.erro = r.error; continue; }

        const mac = normMac(cam.mac) || st.mac || '';
        const macOk = mac && owners.unique(mac) === cam.id; // MAC so desta camera
        const port = Number(cam.porta) || 554;
        const isV380 = cam.tipo === 'v380';
        let found = null;
        let how = '';
        let directErr = '';

        // descoberta V380 (sem senha; qualquer aparelho pode responder): so IP valido da rede local
        const d = disc.find((x) => isLocalLanIp(x.ip)
          && ((cam.v380_id && x.id === String(cam.v380_id)) || (macOk && x.mac === mac)));
        if (d) { found = d.ip; how = 'descoberta V380'; }

        if (!found && macOk) {
          const ips = [...arp].filter(([ip, m]) => m === mac && !claimed.has(ip) && (ip === r.ip || !okIps.has(ip)))
            .map(([ip]) => ip);
          // aparelho que respondeu na varredura; no mesmo IP basta a tabela ARP (Wi-Fi ruim perde a varredura)
          found = ips.find((ip) => scan.has(ip)) || (ips.includes(r.ip) ? r.ip : null);
          if (found) how = `MAC ${mac}`;
        }

        if (!found && !mac && !isV380) {
          // nunca funcionou aqui: testa a URL nos aparelhos com RTSP aberto que nao sao outra camera
          // conhecida. A URL leva a senha: no maximo URL_TRIES rodadas seguidas (ou pedido manual).
          st.sondagens = (st.sondagens || 0) + 1;
          const allowed = st.sondagens <= URL_TRIES || reason === 'pedido manual';
          const candidates = [...scan]
            .filter(([ip, h]) => h.ports[port] === 'open' && !okIps.has(ip) && !claimed.has(ip))
            .filter(([ip]) => { const o = owners.owners.get(arp.get(ip)); return !o || o.has(cam.id); })
            .map(([ip]) => ip)
            .filter((ip) => allowed || ip === r.ip)
            .sort((a, b) => (a === r.ip ? -1 : b === r.ip ? 1 : 0))
            .slice(0, 12);
          for (const ip of candidates) {
            const t = await probe(withHost(r.value, ip), 12);
            if (t.ok) { found = ip; how = 'URL aceita'; break; }
            if (ip === r.ip) {
              directErr = t.error;
              // o proprio IP responde "senha recusada": a camera esta la (problema de senha, nao de IP).
              // Nao testa a URL (que leva a senha) em outros aparelhos da rede.
              if (/\(401\)/.test(t.error)) { directErr = `mesmo IP; ${t.error}`; break; }
            }
          }
          if (!found && !allowed) directErr = directErr || `parou de testar a URL em outros aparelhos depois de ${URL_TRIES} tentativas (use "Verificar cameras agora" para tentar de novo)`;
        }

        if (found && found !== r.ip) {
          let ok = true;
          if (isV380) ok = (await tcpProbe(found, port, 2000)) === 'open';
          else if (how !== 'URL aceita') ok = (await probe(withHost(r.value, found), 15)).ok;
          if (ok && claimed.has(found)) {
            st.erro = `encontrada em ${found}, mas esse IP ja foi atribuido a outra camera nesta verificacao`;
          } else if (ok) {
            claimed.add(found);
            changes.push({ cam, from: r.ip, to: found, how, value: withHost(r.value, found) });
          } else {
            st.erro = `encontrada em ${found} (${how}), mas nao transmitiu la`;
          }
        } else if (found) {
          // continua no mesmo IP: o problema e outro
          const t = isV380
            ? { ok: (await tcpProbe(found, port, 2000)) === 'open', error: `porta ${port} fechada` }
            : await probe(r.value, 15);
          st.erro = t.ok
            ? `mesmo IP e a camera responde direto; falha no go2rtc (veja o log): ${r.error}`
            : `mesmo IP; ${t.error}`;
          if (t.ok && wasGoStuck) stuck.push(cam.id);
        } else if (directErr) {
          st.erro = directErr.startsWith('mesmo IP') ? directErr : `${directErr}; nenhum outro aparelho da rede aceitou a URL`;
        } else {
          st.erro = mac ? `nao encontrada na rede (MAC ${mac}); desligada ou fora da rede?` : 'nao encontrada na rede';
        }
      }

      // 4) aplica mudancas de IP
      if (changes.length) {
        for (const c of changes) mlog(`${c.cam.id}: IP mudou ${c.from} -> ${c.to} (${c.how}); atualizando .env`);
        await applyEnv(Object.fromEntries(changes.map((c) => [c.cam.env, c.value])));
        await sleep(10000);
        const arp2 = await arpTable();
        for (const c of changes) {
          const st = state.cameras[c.cam.id];
          const r2 = await measure(c.cam.id);
          st.ip = c.to;
          st.mudanca = `IP atualizado automaticamente em ${nowStr()}: ${c.from} -> ${c.to} (${c.how})`;
          if (r2.ok) {
            recordOk(st, c.to, r2);
            if (arp2.get(c.to)) st.mac = arp2.get(c.to);
            mlog(`${c.cam.id}: transmitindo de novo em ${c.to}`);
          } else {
            st.erro = `IP atualizado, mas ainda sem video: ${r2.error}`;
            mlog(`${c.cam.id}: IP atualizado, mas ainda sem video (${r2.error})`);
          }
        }
      }

      // go2rtc travado (camera responde direto) em 2 verificacoes seguidas: reinicia o go2rtc,
      // no maximo 1 vez a cada 6 h (derruba o video de todas por alguns segundos)
      if (!changes.length && stuck.length && restartGo2rtc && (!lastAutoRestart || performance.now() - lastAutoRestart > 6 * 3600e3)) {
        lastAutoRestart = performance.now();
        restartGo2rtc(`[monitor] ${stuck.join(', ')} responde(m) direto mas nao pelo go2rtc (2 verificacoes seguidas); reiniciando go2rtc`);
      }

      for (const r of results.filter((x) => !x.ok)) {
        const st = state.cameras[r.cam.id];
        if (st.status !== 'ok') mlog(`${r.cam.id}: FALHA - ${st.erro}`);
      }
      const okCount = cfg.cameras.filter((c) => (state.cameras[c.id] || {}).status === 'ok').length;
      mlog(`resultado: ${okCount}/${cfg.cameras.length} transmitindo`);
    } catch (e) {
      mlog(`erro na verificacao: ${e.stack || e.message}`);
    } finally {
      checking = false;
      if (deferred) {
        // nada foi medido: tenta de novo em 2 min, sem marcar como verificado
        schedule(2 * 60e3, reason);
      } else {
        state.ultimaVerificacao = nowStr();
        try { writeJson(STATE_FILE, state); } catch (e) { mlog(`nao foi possivel gravar ${STATE_FILE}: ${e.message}`); }
        schedule(cfg.intervalo_minutos * 60e3, 'agendada');
        writeStatus(cfg, state);
        writePanelStatus(cfg, state);
      }
    }
  }

  function schedule(ms, reason) {
    clearTimeout(timer);
    nextAt = Date.now() + ms;
    timer = setTimeout(() => runCheck(reason), ms);
  }

  function start() {
    const cfg = loadConfig();
    schedule(cfg.primeira_verificacao_minutos * 60e3, 'inicio do servico');
    writePanelStatus(cfg, loadState()); // ordem da ultima verificacao ja vale para o painel
    mlog(`ativo: verificacao a cada ${cfg.intervalo_minutos} min (primeira em ${cfg.primeira_verificacao_minutos} min)`);
    setInterval(() => {
      if (!fs.existsSync(TRIGGER_FILE)) return;
      try { fs.unlinkSync(TRIGGER_FILE); } catch { /* */ }
      if (!checking) runCheck('pedido manual');
    }, 10000);
  }

  return { start, runCheck };
}

module.exports = { createMonitor, hostOf, withHost };
