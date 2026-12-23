'use strict';
/*
 * Mini-DNS para o Tailscale (roda dentro do launcher.js).
 *
 * Na rede local o nome do painel (CAMERAS_DNS_NOME, ex.: cameras.lan) e resolvido pelo
 * roteador. Fora de casa, o celular com Tailscale nao alcanca o roteador; por isso o
 * painel do Tailscale (Split DNS) manda as consultas desse nome para este PC, e este
 * modulo responde com o IP do Tailscale deste PC.
 *
 * - Escuta UDP 53 SOMENTE no(s) IP(s) do Tailscale (100.64.0.0/10)
 * - Responde SO o nome configurado (A = IP do Tailscale; AAAA = sem registro, o cliente usa o A)
 * - Qualquer outro nome: REFUSED (nao e um DNS de uso geral)
 * - Se o IP do Tailscale mudar (troca de conta etc.), reabre automaticamente
 */

const os = require('os');
const dgram = require('dgram');

function tailscaleIPv4s() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [o1, o2] = a.address.split('.').map(Number);
      if (o1 === 100 && o2 >= 64 && o2 <= 127) ips.push(a.address);
    }
  }
  return ips.sort();
}

/** Le o nome da pergunta (sem compressao, que nao aparece em perguntas). */
function readQuestion(msg) {
  let off = 12;
  const labels = [];
  for (let guard = 0; guard < 64; guard++) {
    if (off >= msg.length) return null;
    const len = msg[off];
    if (len === 0) { off++; break; }
    if (len > 63 || off + 1 + len > msg.length) return null;
    labels.push(msg.toString('latin1', off + 1, off + 1 + len));
    off += 1 + len;
  }
  if (off + 4 > msg.length) return null;
  return { name: labels.join('.').toLowerCase(), qtype: msg.readUInt16BE(off), qclass: msg.readUInt16BE(off + 2), end: off + 4 };
}

function buildReply(msg, q, rcode, answerIp) {
  const question = msg.subarray(12, q.end);
  const header = Buffer.alloc(12);
  msg.copy(header, 0, 0, 2);                             // mesmo id
  const rd = msg[2] & 0x01;                              // repete "recursion desired"
  header[2] = 0x80 | 0x04 | rd;                          // QR=1, AA=1
  header[3] = rcode & 0x0f;                              // RA=0
  header.writeUInt16BE(1, 4);                            // 1 pergunta
  header.writeUInt16BE(answerIp ? 1 : 0, 6);             // respostas
  if (!answerIp) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0);                       // ponteiro para o nome da pergunta
  answer.writeUInt16BE(1, 2);                            // tipo A
  answer.writeUInt16BE(1, 4);                            // classe IN
  answer.writeUInt32BE(60, 6);                           // TTL 60 s
  answer.writeUInt16BE(4, 10);                           // 4 bytes
  answerIp.split('.').forEach((o, i) => { answer[12 + i] = Number(o); });
  return Buffer.concat([header, question, answer]);
}

function createTailscaleDns({ log, getName }) {
  const dlog = (m) => log(`[dns] ${m}`);
  const sockets = new Map(); // ip -> socket
  let lastName = '';
  let warned = '';

  function handle(sock, ip, msg, rinfo) {
    if (msg.length < 17) return;
    if (msg[2] & 0x80) return; // e uma resposta, nao pergunta
    const q = readQuestion(msg);
    if (!q) return;
    const name = String(getName() || '').trim().toLowerCase().replace(/\.$/, '');
    let reply;
    if (!name || q.name !== name || q.qclass !== 1) reply = buildReply(msg, q, 5);       // REFUSED
    else if (q.qtype === 1 || q.qtype === 255) reply = buildReply(msg, q, 0, ip);        // A / ANY
    else reply = buildReply(msg, q, 0);                                                  // NODATA (ex.: AAAA)
    sock.send(reply, rinfo.port, rinfo.address, () => {});
  }

  function open(ip) {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (msg, rinfo) => { try { handle(sock, ip, msg, rinfo); } catch { /* pacote invalido */ } });
    sock.on('error', (e) => {
      const key = `${ip}:${e.code}`;
      if (warned !== key) dlog(`nao foi possivel usar ${ip}:53 (${e.message}); tentando de novo`);
      warned = key;
      try { sock.close(); } catch { /* */ }
      sockets.delete(ip);
    });
    sock.bind(53, ip, () => {
      warned = '';
      dlog(`respondendo "${getName()}" -> ${ip} (consultas do Tailscale em ${ip}:53)`);
    });
    sockets.set(ip, sock);
  }

  function sync() {
    const name = String(getName() || '').trim();
    const want = name ? tailscaleIPv4s() : [];
    if (name !== lastName && name) lastName = name;
    for (const [ip, sock] of sockets) {
      if (!want.includes(ip)) { try { sock.close(); } catch { /* */ } sockets.delete(ip); }
    }
    for (const ip of want) if (!sockets.has(ip)) open(ip);
  }

  return {
    start() {
      sync();
      setInterval(sync, 30000);
    },
  };
}

module.exports = { createTailscaleDns, readQuestion, buildReply };
