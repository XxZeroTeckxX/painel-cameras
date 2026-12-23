'use strict';
// Enderecos fisicos (vizinhos.js) com rede simulada: nenhum arp, netsh ou conexao de verdade.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNeighborKeeper } = require('../service/vizinhos.js');

const MIN = 60e3;
const IP_1 = '192.0.2.11';
const IP_2 = '192.0.2.12';
const MAC_1 = '02-00-00-00-00-01';
const MAC_2 = '02-00-00-00-00-02';
const pastas = [];

/** Rede de mentira: a camera 1 responde se esta ligada e o PC tem (ou consegue) o MAC dela. */
function cenario(ajuste = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vizinhos-'));
  pastas.push(root);
  const macs = ajuste.macs || { camera_1: { mac: MAC_1 }, camera_2: { mac: MAC_2 } };
  fs.mkdirSync(path.join(root, 'config'));
  fs.writeFileSync(path.join(root, 'config', 'monitor.json'), JSON.stringify({
    cameras: [{ id: 'camera_1', env: 'CAMERA_1_URL' }, { id: 'camera_2', env: 'V380_ADDR', porta: 8800 }],
  }));
  fs.writeFileSync(path.join(root, 'config', 'monitor-estado.json'), JSON.stringify({ cameras: macs }));
  const r = {
    arp: new Map([[IP_1, { mac: MAC_1, fixa: false }], [IP_2, { mac: MAC_2, fixa: false }]]),
    ligada: true, ouveAviso: true, rede: true, recusa: false,
    agora: 0, comandos: [], logs: [], conexoes: 0, ...ajuste.rede,
  };
  const io = {
    arpTable: async () => new Map(r.arp),
    interfaceFor: () => (r.rede ? 'Ethernet' : ''),
    tcpOpen: async (ip) => {
      r.conexoes++;
      if (ip !== IP_1) return true;
      if (!r.ligada) return false;
      if (r.arp.has(ip)) return true;
      if (r.ouveAviso) r.arp.set(ip, { mac: MAC_1, fixa: false });
      return r.ouveAviso;
    },
    addNeighbor: async (placa, ip, mac) => {
      r.comandos.push(`add ${ip}`);
      if (r.recusa) return { ok: false, out: 'Acesso negado.' };
      r.arp.set(ip, { mac, fixa: true });
      return { ok: true, out: '' };
    },
    removeNeighbor: async (placa, ip) => { r.comandos.push(`del ${ip}`); r.arp.delete(ip); return { ok: true, out: '' }; },
    now: () => r.agora,
  };
  const k = createNeighborKeeper({
    root, io, log: (m) => r.logs.push(m),
    getEnv: () => ({ CAMERA_1_URL: `rtsp://usuario:SEGREDO@${IP_1}:554/stream1`, V380_ADDR: IP_2 }),
  });
  return { r, k };
}
test.after(() => { for (const p of pastas) fs.rmSync(p, { recursive: true, force: true }); });

test('todas as câmeras encontradas: nenhum comando e nenhuma conexão', async () => {
  const { r, k } = cenario();
  await k.ensure();
  assert.deepEqual([r.comandos, r.logs, r.conexoes], [[], [], 0]);
});

test('câmera que responde à busca normal depois do boot: não mexe', async () => {
  const { r, k } = cenario();
  r.arp.delete(IP_1);
  await k.ensure();
  assert.deepEqual([r.comandos, r.logs], [[], []]);
});

test('câmera que não ouve a busca: informa o endereço físico, ela volta e a senha não vai para o log', async () => {
  const { r, k } = cenario({ rede: { ouveAviso: false } });
  r.arp.delete(IP_1);
  await k.ensure();
  assert.equal(r.arp.get(IP_1)?.fixa, true);
  assert.match(r.logs[0], /VOLTOU/);
  assert.ok(!r.comandos.some((c) => c.includes(IP_2)));
  assert.ok(!r.logs.join().includes('SEGREDO'));

  r.agora += 6 * MIN; // conferencia com a camera ok: mantem
  await k.ensure();
  assert.equal(r.arp.get(IP_1)?.fixa, true);

  r.ligada = false;
  r.agora += 6 * MIN; // 1a falha: ainda mantem
  await k.ensure();
  assert.ok(r.arp.has(IP_1));
  r.agora += MIN; // 2a falha seguida: retira a entrada
  await k.ensure();
  assert.ok(!r.arp.has(IP_1));
  assert.match(r.logs[1], /retirado/);
});

test('câmera desligada: desfaz, espaça as tentativas e não enche o log; religada, volta', async () => {
  const { r, k } = cenario({ rede: { ligada: false } });
  r.arp.delete(IP_1);
  await k.ensure();
  assert.ok(!r.arp.has(IP_1));
  const antes = r.comandos.length;
  for (let i = 0; i < 60; i++) { r.agora += MIN; await k.ensure(); }
  assert.ok(r.comandos.slice(antes).filter((c) => c.startsWith('add')).length <= 8);
  assert.equal(r.logs.length, 1);
  Object.assign(r, { ligada: true, ouveAviso: false, agora: r.agora + 11 * MIN });
  await k.ensure();
  assert.match(r.logs[1], /VOLTOU/);
});

test('na dúvida, não mexe: IP com outro MAC, MAC repetido ou rede ainda fora do ar', async () => {
  const outro = cenario();
  outro.r.arp.set(IP_1, { mac: '02-00-00-00-00-99', fixa: false });
  const repetido = cenario({ macs: { camera_1: { mac: MAC_1 }, camera_2: { mac: MAC_1 } }, rede: { ouveAviso: false } });
  repetido.r.arp.clear();
  const semRede = cenario({ rede: { rede: false } });
  semRede.r.arp.clear();
  for (const { r, k } of [outro, repetido, semRede]) {
    await k.ensure();
    assert.deepEqual(r.comandos, []);
  }
});

test('Windows recusa o comando: registra o motivo', async () => {
  const { r, k } = cenario({ rede: { ouveAviso: false, recusa: true } });
  r.arp.delete(IP_1);
  await k.ensure();
  assert.match(r.logs[0], /recusou.*Acesso negado/);
});
