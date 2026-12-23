'use strict';
// Porteiro do painel diante de um go2rtc simulado.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createProxy } = require('../service/proxy.js');

const TS = 'meu-pc.exemplo.ts.net';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'porteiro-'));
fs.mkdirSync(path.join(root, 'www'));
fs.writeFileSync(path.join(root, 'www', 'cameras.json'), JSON.stringify([{ id: 'camera_1', nome: 'Câmera 1', max: 'camera_1_max' }]));

const pedidos = [];
const upstream = http.createServer((req, res) => { pedidos.push(req.url); res.end('ok'); });
upstream.on('upgrade', (req, socket) => {
  pedidos.push(req.url);
  socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
});

let contaOk = true;
let porta;
let proxy;

const livre = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function pedir(texto) {
  return new Promise((resolve) => {
    const s = net.connect(porta, '127.0.0.1', () => s.write(texto));
    let buf = '';
    const fim = () => { s.destroy(); resolve(Number((/^HTTP\/1\.1 (\d+)/.exec(buf) || [])[1])); };
    s.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n')) fim(); });
    s.on('error', fim);
    s.setTimeout(3000, fim);
  });
}
const get = (host, caminho = '/', extra = '') => pedir(`GET ${caminho} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${extra}\r\n`);
const ws = (host, query, extra = '') => pedir(`GET /api/ws?${query} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
  + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);

test.before(async () => {
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', r); });
  porta = await livre();
  proxy = createProxy({ root, log: () => {}, port: porta, upstreamPort: upstream.address().port, getHostNames: () => ['cameras.lan'], isTailscaleOk: () => contaOk });
  proxy.start();
  await new Promise((r) => { setTimeout(r, 200); });
});
test.after(() => { proxy.close(); upstream.close(); upstream.closeAllConnections(); fs.rmSync(root, { recursive: true, force: true }); });

test('entrega o painel pelos nomes conhecidos e recusa os outros (DNS rebinding)', async () => {
  assert.equal(await get('localhost'), 200);
  assert.equal(await get('cameras.lan'), 200);
  assert.equal(await get('site-de-fora.example'), 403);
});

test('rotas de administração do go2rtc não passam', async () => {
  for (const rota of ['/api/streams', '/api/config', '/api/exit', '/%61pi/config']) assert.equal(await get('localhost', rota), 404, rota);
});

test('vídeo só de câmera cadastrada, e nada além do id chega ao go2rtc', async () => {
  assert.equal(await ws('localhost', 'src=desconhecida'), 403);
  pedidos.length = 0;
  assert.equal(await ws('192.0.2.1', 'src=camera_1'), 403);
  assert.equal(await ws('cameras.lan', 'src=camera_1&name=outra&url=http://192.0.2.9'), 101);
  assert.deepEqual(pedidos, ['/api/ws?src=camera_1']);
});

test('o navegador deste PC recebe a versão máxima; os outros, a leve', async () => {
  pedidos.length = 0;
  await ws('localhost', 'src=camera_1');
  await ws(TS, 'src=camera_1');
  assert.deepEqual(pedidos, ['/api/ws?src=camera_1_max', '/api/ws?src=camera_1']);
});

test('pelo Tailscale Serve, só com a conta autorizada', async () => {
  contaOk = false;
  assert.equal(await get(TS), 403);
  assert.equal(await ws(TS, 'src=camera_1'), 403);
  assert.equal(await get('localhost', '/', 'Tailscale-User-Login: alguem@exemplo\r\n'), 403);
  assert.equal(await get('localhost'), 200);
  contaOk = true;
  assert.equal(await get(TS), 200);
});
