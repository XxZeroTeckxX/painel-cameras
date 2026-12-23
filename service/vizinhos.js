'use strict';
/*
 * Endereco fisico (MAC) das cameras na tabela de vizinhos do Windows (roda dentro do launcher.js).
 *
 * Problema: depois de reiniciar o PC, uma camera as vezes "sumia" so para este PC e continuava
 * online no aplicativo dela. Para falar com a camera o Windows precisa do MAC; ele o esquece ao
 * reiniciar e pergunta de novo a rede inteira (ARP). Algumas cameras deixam de ouvir avisos gerais
 * do Wi-Fi depois de um tempo e nao respondem, embora a conversa direta funcione.
 *
 * O que este modulo faz: se uma camera cadastrada nao tem MAC na tabela E nao responde na porta
 * dela, informa ao Windows o MAC que o monitor ja aprendeu (config\monitor-estado.json) e testa de
 * novo. Respondeu: mantem. Nao respondeu: desfaz na hora (camera desligada ou em outra rede).
 *   - So age em camera que NAO esta sendo encontrada; as outras nao sao tocadas.
 *   - Entrada temporaria (store=active): some ao reiniciar o PC.
 *   - Entrada mantida e conferida a cada 5 min; 2 falhas seguidas => e removida, para o monitor
 *     poder procurar a camera em outro IP.
 *   - MAC usado por mais de uma camera (repetidor) ou IP que responde com outro MAC: nao mexe.
 * O log ("[vizinhos]") diz se informar o MAC trouxe a camera de volta.
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');
const { hostOf } = require('./monitor');

const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const ARP = path.join(SYS32, 'ARP.EXE');
const NETSH = path.join(SYS32, 'netsh.exe');
const MAC = /^[0-9a-f]{2}(-[0-9a-f]{2}){5}$/;

function run(file, args, timeout = 10000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

/** A porta da camera aceita conexao? (so abre e fecha; nao envia nada) */
function tcpOpen(ip, port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port });
    const done = (r) => { clearTimeout(t); s.destroy(); resolve(r); };
    const t = setTimeout(() => done(false), ms);
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

/** Tabela do Windows: ip -> { mac, fixa }. "fixa" = estatico/static (o resto e dinamico). */
async function arpTable() {
  const r = await run(ARP, ['-a']);
  const map = new Map();
  for (const m of r.out.matchAll(/(\d+\.\d+\.\d+\.\d+)\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})\s+(\S+)/gi)) {
    const mac = m[2].toLowerCase();
    if (mac !== '00-00-00-00-00-00') map.set(m[1], { mac, fixa: /^(est|sta)/i.test(m[3]) });
  }
  return map;
}

async function addNeighbor(iface, ip, mac) {
  // uma entrada "inacessivel" deixada pela pergunta sem resposta faz o "add" falhar: apaga antes
  await removeNeighbor(iface, ip);
  return run(NETSH, ['interface', 'ipv4', 'add', 'neighbors', iface, ip, mac, 'store=active']);
}
function removeNeighbor(iface, ip) {
  return run(NETSH, ['interface', 'ipv4', 'delete', 'neighbors', iface, ip, 'store=active']);
}

const toInt = (ip) => ip.split('.').reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
/** Nome da placa deste PC que esta na mesma rede do IP ('' se nenhuma: a rede ainda nao subiu). */
function interfaceFor(ip) {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address === ip) continue;
      const mask = toInt(a.netmask);
      if ((toInt(a.address) & mask) === (toInt(ip) & mask)) return name;
    }
  }
  return '';
}

const REAL = { arpTable, addNeighbor, removeNeighbor, tcpOpen, interfaceFor, now: () => performance.now() };

/** "io" so e trocado nos testes (comandos simulados). */
function createNeighborKeeper({ root, log, getEnv, io = REAL }) {
  const nlog = (msg) => log(`[vizinhos] ${msg}`);
  const CHECK_KEPT_MS = 5 * 60e3;
  const RETRY_MIN = [1, 2, 5, 10]; // espera entre tentativas numa camera que nao responde
  const states = new Map(); // id -> { tries, nextAt, checkAt, fails, told }
  let busy = null;

  const readJson = (name) => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'config', name), 'utf8')); } catch { return {}; }
  };

  /** Cameras com IP e MAC conhecidos (MAC de uma camera so). */
  function targets() {
    const cams = readJson('monitor.json').cameras;
    const known = readJson('monitor-estado.json').cameras || {};
    const env = getEnv() || {};
    const uses = new Map();
    for (const st of Object.values(known)) if (st && st.mac) uses.set(st.mac, (uses.get(st.mac) || 0) + 1);
    const list = [];
    for (const cam of Array.isArray(cams) ? cams : []) {
      const ip = env[cam.env] ? hostOf(env[cam.env]) : '';
      const mac = String((known[cam.id] || {}).mac || '').toLowerCase();
      if (net.isIPv4(ip) && MAC.test(mac) && uses.get(mac) === 1) list.push({ id: cam.id, ip, mac, port: Number(cam.porta) || 554 });
    }
    return list;
  }

  async function checkOne(t, entry) {
    const st = states.get(t.id) || { tries: 0, nextAt: 0, checkAt: 0, fails: 0, told: false };
    states.set(t.id, st);
    const healthy = () => { st.tries = 0; st.nextAt = 0; st.told = false; };

    if (entry && !entry.fixa) { healthy(); return; } // o Windows achou sozinho (ou o IP e de outro aparelho)
    const iface = io.interfaceFor(t.ip);
    if (!iface) return; // rede ainda nao subiu

    if (entry && entry.fixa) {
      if (entry.mac !== t.mac || io.now() < st.checkAt) return;
      st.checkAt = io.now() + CHECK_KEPT_MS;
      if (await io.tcpOpen(t.ip, t.port, 5000)) { st.fails = 0; return; }
      if (++st.fails < 2) { st.checkAt = 0; return; } // confere de novo na proxima rodada
      st.fails = 0;
      await io.removeNeighbor(iface, t.ip);
      nlog(`${t.id}: parou de responder; endereco fisico informado foi retirado (a busca normal continua)`);
      return;
    }

    if (io.now() < st.nextAt) return;
    if (await io.tcpOpen(t.ip, t.port, 4000)) { healthy(); return; } // a pergunta normal bastou
    const r = await io.addNeighbor(iface, t.ip, t.mac);
    const back = r.ok && (await io.tcpOpen(t.ip, t.port, 4000) || await io.tcpOpen(t.ip, t.port, 4000));
    if (back) {
      nlog(`${t.id}: nao era encontrada em ${t.ip}; informado o endereco fisico ${t.mac} ao Windows e ela VOLTOU a responder`);
      healthy();
      st.fails = 0;
      st.checkAt = io.now() + CHECK_KEPT_MS;
      return;
    }
    await io.removeNeighbor(iface, t.ip);
    st.nextAt = io.now() + RETRY_MIN[Math.min(st.tries, RETRY_MIN.length - 1)] * 60e3;
    st.tries++;
    if (!st.told) {
      st.told = true;
      nlog(r.ok
        ? `${t.id}: nao responde em ${t.ip} nem com o endereco fisico ${t.mac} informado (desligada, sem Wi-Fi ou em outra rede?); desfeito`
        : `${t.id}: nao responde em ${t.ip} e o Windows recusou o endereco fisico: ${r.out.split(/\r?\n/)[0] || 'sem detalhe'}`);
    }
  }

  async function doEnsure() {
    const list = targets();
    if (!list.length) return;
    const arp = await io.arpTable();
    await Promise.all(list.map((t) => checkOne(t, arp.get(t.ip)).catch((e) => nlog(`${t.id}: erro: ${e.message}`))));
  }

  /** Uma rodada (chamadas ao mesmo tempo esperam a que ja esta em andamento). */
  function ensure() {
    if (!busy) busy = doEnsure().catch((e) => nlog(`erro: ${e.message}`)).finally(() => { busy = null; });
    return busy;
  }

  /** Antes de iniciar o video: espera a 1a rodada, no maximo maxMs (normal: menos de 1 s). */
  function beforeStart(maxMs = 15000) {
    let t;
    return Promise.race([ensure(), new Promise((r) => { t = setTimeout(r, maxMs); })]).finally(() => clearTimeout(t));
  }

  return { ensure, beforeStart, start: () => { setInterval(ensure, 60e3); } };
}

module.exports = { createNeighborKeeper, arpTable, addNeighbor, removeNeighbor, interfaceFor };
