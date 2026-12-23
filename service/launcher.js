#!/usr/bin/env node
'use strict';
/*
 * Supervisor do servico de cameras.
 *  - carrega ..\.env no ambiente
 *  - encerra instancias antigas (go2rtc/ffmpeg/ponte V380) que tenham ficado orfas
 *  - inicia bin\go2rtc.exe com config\go2rtc.yaml
 *  - grava logs diarios em logs\ (mantem 14 dias)
 *  - reinicia o go2rtc se ele cair (com espera progressiva)
 *  - reinicia o go2rtc se os IPs mudarem (ex.: Tailscale/rede sobe depois do boot)
 *  - monitor de cameras (monitor.js): confere de hora em hora e redescobre cameras que mudaram de IP
 *  - enderecos fisicos (vizinhos.js): ajuda o Windows a achar camera que nao responde depois do boot
 *  - guarda do Tailscale (tailscale.js): bloqueia o painel no Tailscale se a conta ativa nao for TAILSCALE_CONTA
 *  - porteiro do painel (proxy.js): atende a rede na porta CAMERAS_PORT e so repassa ao go2rtc
 *    (que fica em 127.0.0.1) o que o painel usa, para cameras cadastradas
 *  - mini-DNS (dns.js): responde CAMERAS_DNS_NOME (ex.: cameras.lan) para quem vem pelo Tailscale
 *  - HTTPS na rede local (tls.js + proxy.js): certificado do Tailscale para o app instalavel
 *
 * Executado pela tarefa agendada "Cameras" (inicia no boot, como SYSTEM).
 * Para testar manualmente:  bin\node.exe service\launcher.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { createMonitor } = require('./monitor');
const { createTailscaleGuard } = require('./tailscale');
const { createProxy } = require('./proxy');
const { createTailscaleDns } = require('./dns');
const { createTlsManager } = require('./tls');
const { createNeighborKeeper } = require('./vizinhos');
const { writeFileAtomic } = require('./util');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const LOG_DIR = path.join(ROOT, 'logs');
const ENV_FILE = path.join(ROOT, '.env');
const CONFIG = path.join('config', 'go2rtc.yaml');
const GO2RTC = path.join(BIN, 'go2rtc.exe');
const KEEP_LOG_DAYS = 14;
const REQUIRED = [];
// tempos medidos pelo relogio monotonic (performance.now): ajuste de hora no boot nao afeta
const uptime = () => performance.now();
const SERVICE_START = uptime();

// "Parar" do Gerenciar.cmd: grava config\parado. O servico fica parado ate a opcao
// Iniciar/Reiniciar/Instalar (que apagam o arquivo) ou ate o PC reiniciar: a verificacao de 5 em
// 5 min da tarefa agendada chega aqui e sai sem fazer nada enquanto o arquivo for mais novo que
// o boot. A tarefa continua ativa, entao o servico volta sozinho no boot seguinte.
const STOP_FLAG = path.join(ROOT, 'config', 'parado');
try {
  const parado = fs.statSync(STOP_FLAG).mtimeMs;
  const bootAt = Date.now() - os.uptime() * 1000;
  if (parado > bootAt) process.exit(0);
  fs.unlinkSync(STOP_FLAG); // o PC reiniciou depois do "Parar": volta ao normal
} catch { /* sem o arquivo: segue normal */ }

// ------------------------------------------------------------------ logs

fs.mkdirSync(LOG_DIR, { recursive: true });

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

let logDay = '';
let logStream = null;
let logFailedAt = 0;
/** Arquivo de log do dia. Se falhar (disco cheio, pasta apagada), tenta reabrir a cada 30 s. */
function logFile() {
  const day = today();
  if (day !== logDay || !logStream) {
    if (!logStream && logFailedAt && uptime() - logFailedAt < 30e3) return null;
    if (logStream) { try { logStream.end(); } catch { /* ja fechado */ } }
    logDay = day;
    try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* tenta abrir mesmo assim */ }
    const s = fs.createWriteStream(path.join(LOG_DIR, `cameras-${day}.log`), { flags: 'a' });
    s.on('error', () => { if (logStream === s) { logStream = null; logFailedAt = uptime(); } });
    logStream = s;
    pruneLogs();
  }
  return logStream;
}

function pruneLogs() {
  const limit = Date.now() - KEEP_LOG_DAYS * 86400e3;
  let files = [];
  try { files = fs.readdirSync(LOG_DIR); } catch { return; }
  for (const f of files) {
    if (!/^cameras-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
    const full = path.join(LOG_DIR, f);
    try { if (fs.statSync(full).mtimeMs < limit) fs.unlinkSync(full); } catch { /* ignora */ }
  }
}

function writeLines(prefix, text) {
  const out = logFile();
  if (!out) return;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const s = prefix ? `${prefix} ${line}\n` : `${line}\n`;
    out.write(s);
    if (process.stdout.isTTY) process.stdout.write(s);
  }
}

function log(msg) {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${today()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  writeLines('', `${ts} [launcher] ${msg}`);
}

/** Junta pedacos recebidos do pipe e entrega linhas completas. */
function lineSplitter(onLine) {
  let rest = '';
  return (chunk) => {
    const parts = (rest + chunk.toString()).split(/\r?\n/);
    rest = parts.pop();
    for (const p of parts) if (p.trim()) onLine(p);
  };
}

/** Converte uma linha JSON do go2rtc em texto: "HH:MM:SS.mmm INF [api] listen addr=:80". */
function formatGoLog(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return line; }
  if (!ev || typeof ev !== 'object') return line;
  const LV = { trace: 'TRC', debug: 'DBG', info: 'INF', warn: 'WRN', error: 'ERR', fatal: 'FTL', panic: 'PNC' };
  const t = typeof ev.time === 'number' ? new Date(ev.time) : new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}.${p(t.getMilliseconds(), 3)}`;
  const fields = Object.entries(ev)
    .filter(([k]) => !['time', 'level', 'message'].includes(k))
    .map(([k, v]) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return `${k}=${/[\s"]/.test(s) ? JSON.stringify(s) : s}`;
    });
  return [ts, LV[ev.level] || ev.level || '???', ev.message || '', ...fields].filter(Boolean).join(' ');
}

// Avisos repetidos do go2rtc (ex.: camera com Wi-Fi ruim da "i/o timeout" a cada poucos
// segundos, mais de 1000 linhas por dia): a 1a vez vai para o log na hora; as repeticoes
// dentro de 10 min viram uma linha de resumo.
const REPEAT_MS = 10 * 60e3;
const repeats = new Map(); // texto sem hora/portas -> { since, count, level }
function repeatKey(text) {
  // sem hora e sem nivel (o resumo repete o nivel); portas de conexao variam a cada tentativa
  return text.replace(/^\S+ (WRN|ERR) /, '').replace(/:\d{2,5}(?=->)/g, ':N').replace(/@ [0-9a-f]{6,}/gi, '@ *').slice(0, 400);
}
function flushRepeat(key, r) {
  if (!r.count) return;
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  writeLines('', `${ts} ${r.level || 'WRN'} (repetido ${r.count}x em ${Math.max(1, Math.round((uptime() - r.since) / 60e3))} min) ${key}`);
}
function logGoLine(text) {
  const lv = /^\S+ (WRN|ERR) /.exec(text);
  if (!lv) { writeLines('', text); return; }
  const key = repeatKey(text);
  const r = repeats.get(key);
  if (r && uptime() - r.since < REPEAT_MS) { r.count++; return; }
  if (r) flushRepeat(key, r);
  repeats.set(key, { since: uptime(), count: 0, level: lv[1] });
  writeLines('', text);
}
setInterval(() => {
  for (const [key, r] of repeats) {
    if (uptime() - r.since >= REPEAT_MS) { flushRepeat(key, r); repeats.delete(key); }
  }
}, 60e3).unref();

// ------------------------------------------------------------------ .env

function parseEnv(file) {
  const vars = {};
  for (let line of fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) throw new Error(`Arquivo nao encontrado: ${ENV_FILE}`);
  let vars = parseEnv(ENV_FILE);
  // .env vazio/corrompido (ex.: queda de energia na hora de gravar): volta o .env.anterior,
  // senao as cameras e a guarda do Tailscale (TAILSCALE_CONTA) ficariam sem configuracao
  const prev = `${ENV_FILE}.anterior`;
  if (!Object.keys(vars).length && fs.existsSync(prev)) {
    const old = parseEnv(prev);
    if (Object.keys(old).length) {
      try { fs.copyFileSync(ENV_FILE, `${ENV_FILE}.corrompido`); } catch { /* */ }
      fs.copyFileSync(prev, ENV_FILE);
      log('ERRO: .env estava vazio ou ilegivel; restaurado do .env.anterior (o defeituoso ficou em .env.corrompido)');
      vars = old;
    }
  }
  const missing = REQUIRED.filter((k) => !vars[k]);
  if (missing.length) throw new Error(`Defina no .env: ${missing.join(', ')}`);
  return vars;
}

// ------------------------------------------------------------------ limpeza

/** Encerra processos orfaos de execucoes anteriores (somente os desta pasta). */
function killStale() {
  const script = `
    $bin = '${BIN.replace(/'/g, "''")}'
    Get-CimInstance Win32_Process -Filter "Name='go2rtc.exe' OR Name='ffmpeg.exe' OR Name='ffprobe.exe' OR Name='node.exe'" |
      Where-Object {
        $_.ProcessId -ne ${process.pid} -and $_.ExecutablePath -and
        $_.ExecutablePath.StartsWith($bin, [StringComparison]::OrdinalIgnoreCase) -and
        ($_.Name -ne 'node.exe' -or $_.CommandLine -like '*v380-bridge.js*')
      } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; "$($_.Name) $($_.ProcessId)" }
  `;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
    if (out) log(`Processos antigos encerrados: ${out.split(/\r?\n/).join(', ')}`);
  } catch (e) {
    log(`Aviso: nao foi possivel verificar processos antigos: ${e.message}`);
  }
}

// ------------------------------------------------------------------ rede

/** IPv4 locais atuais (LAN, Tailscale...). O WebRTC do go2rtc so usa os IPs que existiam ao iniciar. */
function currentIps() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) ips.push(a.address);
    }
  }
  return ips.sort().join(',');
}

// ------------------------------------------------------------------ supervisor

let child = null;
let stopping = false;
let delay = 2000;
let startedIps = '';
let restartRequested = false;
let goGeneration = 0; // quantas vezes o go2rtc foi iniciado (o monitor usa para detectar reinicio no meio da medicao)

/** Encerra o go2rtc e os filhos dele (ffmpeg, ponte V380); o 'exit' agenda o novo inicio. */
function restartGo2rtc(reason) {
  if (!child) return;
  if (reason) log(reason);
  restartRequested = true;
  const proc = child;
  if (!proc.pid) return;
  execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, (err) => {
    if (err && child === proc) proc.kill();
  });
}

function watchNetwork() {
  setInterval(() => {
    if (!child || stopping) return;
    const now = currentIps();
    if (now !== startedIps) {
      restartGo2rtc(`IPs da maquina mudaram (${startedIps || 'nenhum'} -> ${now || 'nenhum'}); reiniciando go2rtc`);
    }
  }, 30000);
}

let currentEnv = {};

// Preload (cameras sempre conectadas): se uma camera estava fora do ar quando o go2rtc
// subiu (volta de queda de energia, troca de rede/IP, Wi-Fi da camera piscando), o go2rtc
// desiste dela e ela so conecta quando alguem abre o painel. Nos primeiros 15 min depois de
// cada inicio "de verdade" do go2rtc (servico iniciando, troca de IP, .env, queda), reinicia
// o go2rtc para tentar de novo (no maximo 4 vezes). Reinicios feitos por esta regra nao abrem
// uma janela nova: camera desligada de vez nao vira reinicio sem fim.
let preloadRetryTimer = null;
let preloadRetries = 0;
let preloadWindowStart = SERVICE_START;
let restartForPreload = false;
function watchGoEvent(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (!ev || ev.level !== 'error' || !/streams\/streams\.go/.test(String(ev.caller || ''))) return;
  if (preloadRetryTimer || preloadRetries >= 4 || uptime() - preloadWindowStart > 15 * 60e3) return;
  preloadRetryTimer = setTimeout(() => {
    preloadRetryTimer = null;
    if (!child) return; // go2rtc ja caiu/reiniciou por outro motivo: esse inicio tenta de novo
    preloadRetries++;
    restartForPreload = true;
    restartGo2rtc(`preload de camera falhou ao iniciar; reiniciando go2rtc para tentar de novo (${preloadRetries}/4)`);
  }, 90e3);
}

/** Chamado a cada inicio do go2rtc: abre (ou nao) uma nova janela de tentativas do preload. */
function onGoStart() {
  // tentativa pendente de um go2rtc anterior nao vale mais (este inicio ja tenta de novo)
  clearTimeout(preloadRetryTimer);
  preloadRetryTimer = null;
  if (!restartForPreload) {
    preloadWindowStart = uptime();
    preloadRetries = 0;
  }
  restartForPreload = false;
}

/**
 * Le uma variavel direto do .env (sem recarregar o resto).
 * Retorna o valor ('' se vazia), undefined se a variavel nao existe e null se o .env nao
 * pode ser lido (arquivo travado/ausente) -- quem chama decide o que fazer na duvida.
 */
function readEnvVar(name) {
  let text;
  try { text = fs.readFileSync(ENV_FILE, 'utf8'); } catch { return null; }
  let value;
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=(.*)$/.exec(line);
    if (m && m[1] === name) value = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return value;
}

/** Atualiza variaveis no .env (mantendo comentarios/ordem); backup em .env.anterior. */
function updateEnvFile(changes) {
  const text = fs.readFileSync(ENV_FILE, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  for (const [key, value] of Object.entries(changes)) {
    // a ultima ocorrencia e a que vale (igual ao loadEnv/readEnvVar)
    const i = lines.findLastIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else lines.splice(lines.length - (lines[lines.length - 1] === '' ? 1 : 0), 0, `${key}=${value}`);
  }
  fs.copyFileSync(ENV_FILE, `${ENV_FILE}.anterior`);
  writeFileAtomic(ENV_FILE, lines.join(eol));
}

/** Usado pelo monitor quando uma camera muda de IP: grava o .env, recarrega e reinicia o go2rtc. */
async function applyEnv(changes) {
  updateEnvFile(changes);
  currentEnv = loadEnv();
  restartGo2rtc(`.env atualizado (${Object.keys(changes).join(', ')}); reiniciando go2rtc`);
}

/** Portas: a da rede (proxy) e a interna do go2rtc (so 127.0.0.1). */
function ports(env) {
  const publicPort = parseInt(env.CAMERAS_PORT || '80', 10) || 80;
  let internal = parseInt(env.CAMERAS_PORTA_INTERNA || '1984', 10) || 1984;
  if (internal === publicPort) internal = publicPort === 1984 ? 1985 : 1984;
  return { publicPort, internal };
}

function scheduleStart(reason) {
  if (stopping) return;
  // agenda antes de registrar: mesmo que o log falhe, o go2rtc volta
  setTimeout(() => start(), delay);
  const wait = delay;
  delay = Math.min(delay * 2, 60000);
  log(`${reason}; iniciando de novo em ${wait / 1000}s`);
}

function start() {
  if (stopping || child) return;
  const env = currentEnv;
  const startedAt = uptime();
  startedIps = currentIps();
  const { internal } = ports(env);
  const withAuth = !!(env.CAMERAS_USER && env.CAMERAS_PASSWORD);
  // Login opcional: como todo acesso chega pelo proxy (127.0.0.1), local_auth faz o go2rtc
  // exigir a senha tambem de conexoes locais.
  const auth = withAuth ? { username: env.CAMERAS_USER, password: env.CAMERAS_PASSWORD, local_auth: true } : {};
  log(`Iniciando go2rtc (interno 127.0.0.1:${internal}, ${withAuth ? 'com senha' : 'sem senha'})`);
  // - porta/senha passadas como config extra (variaveis ${...} viram "segredos" mascarados
  //   no log do go2rtc, e senha vazia no YAML ficaria como texto literal)
  // - log em JSON: o mascaramento de segredos do go2rtc quebra o formato texto dele
  //   ("zerolog: could not write event"); aqui o JSON e convertido para texto (formatGoLog)
  const extra = JSON.stringify({ api: { listen: `127.0.0.1:${internal}`, ...auth }, log: { format: 'json' } });

  let proc;
  try {
    proc = spawn(GO2RTC, ['-config', CONFIG, '-config', extra], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    scheduleStart(`Falha ao iniciar go2rtc: ${e.message}`);
    return;
  }
  child = proc;
  goGeneration++;
  onGoStart();
  let ended = false;
  const onEnd = (why) => {
    if (ended) return;
    ended = true;
    if (child === proc) child = null;
    if (stopping) return;
    // se rodou bem por 5 min (ou foi reinicio pedido), volta a espera para o minimo
    const requested = restartRequested;
    if (requested || uptime() - startedAt > 5 * 60e3) delay = 2000;
    restartRequested = false;
    scheduleStart(requested ? 'go2rtc parado para reiniciar' : why);
  };
  proc.stdout.on('data', lineSplitter((line) => {
    watchGoEvent(line);
    logGoLine(formatGoLog(line));
  }));
  proc.stderr.on('data', lineSplitter((line) => writeLines('', line)));
  // sem pid = o processo nem chegou a existir (exe ausente/bloqueado): o Node nao emite 'exit'
  proc.on('error', (e) => {
    if (!proc.pid) onEnd(`Falha ao iniciar go2rtc: ${e.message}`);
    else log(`go2rtc: ${e.message}`);
  });
  proc.on('exit', (code, signal) => onEnd(`go2rtc encerrou (codigo ${code ?? signal})`));
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  log('Encerrando');
  if (child && child.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch { child.kill(); }
  }
  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);
process.on('uncaughtException', (e) => { log(`Erro inesperado: ${e.stack || e}`); });

try {
  log(`=== Servico de cameras iniciando (pasta ${ROOT}) ===`);
  currentEnv = loadEnv();
  killStale();
  // camera que o Windows nao encontra depois do boot: informa o endereco fisico dela antes de o
  // go2rtc tentar conectar (senao o preload falha e o go2rtc reinicia ate 4 vezes). Ver vizinhos.js
  const neighbors = createNeighborKeeper({ root: ROOT, log, getEnv: () => currentEnv });
  neighbors.beforeStart().finally(() => { start(); neighbors.start(); });
  watchNetwork();
  const { publicPort, internal } = ports(currentEnv);
  const httpsPort = parseInt(currentEnv.CAMERAS_HTTPS_PORT || '443', 10) || 443;
  const guard = createTailscaleGuard({
    log,
    // lido do arquivo a cada checagem: mudar a conta no .env vale sem reiniciar
    getExpected: () => readEnvVar('TAILSCALE_CONTA'),
  });
  const proxy = createProxy({
    root: ROOT, log, port: publicPort, upstreamPort: internal, httpsPort,
    // nomes aceitos no cabecalho Host (protecao contra DNS rebinding), alem de IPs locais e *.ts.net
    getHostNames: () => [readEnvVar('CAMERAS_DNS_NOME'), readEnvVar('CAMERAS_HTTPS_NOME')],
    // Tailscale Serve (https *.ts.net) so com a conta autorizada ativa, como o firewall da guarda
    isTailscaleOk: () => guard.isAccountOk(),
  });
  proxy.start();
  guard.start();
  // HTTPS na rede local com o certificado do Tailscale: app instalavel em aparelhos sem Tailscale.
  // So pede certificado com a conta autorizada ativa (nunca na rede Tailscale de outra conta).
  createTlsManager({
    root: ROOT,
    log,
    getName: () => readEnvVar('CAMERAS_HTTPS_NOME'),
    isAccountOk: () => guard.isAccountOk(),
    onChange: (creds) => proxy.setTls(creds),
  }).start();
  createMonitor({
    root: ROOT,
    log,
    getEnv: () => currentEnv,
    isRunning: () => !!child,
    getGeneration: () => goGeneration,
    applyEnv,
    restartGo2rtc,
  }).start();
  // nome do painel no Tailscale (Split DNS aponta para este PC); na rede local quem responde e o roteador
  createTailscaleDns({ log, getName: () => readEnvVar('CAMERAS_DNS_NOME') }).start();
} catch (e) {
  log(`ERRO: ${e.message}`);
  // sai com erro: a tarefa agendada tenta de novo (reinicio por falha a cada 1 min e, como
  // reforco, a verificacao de 5 em 5 min do Instalar.cmd)
  setTimeout(() => process.exit(1), 500);
}
