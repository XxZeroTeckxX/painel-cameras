'use strict';
// Guarda do Tailscale com comandos simulados: nenhum comando real é executado.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');

const CONTA = 'conta@exemplo';
const leituras = [];
const firewall = [];

const status = (login, state = 'Running') => JSON.stringify({
  BackendState: state, Self: { UserID: 1 }, User: { 1: { LoginName: login } }, CurrentTailnet: { Name: login },
});

cp.execFile = (file, args, opts, cb) => {
  const exe = String(file).toLowerCase();
  if (exe.endsWith('tailscale.exe')) {
    const r = leituras.shift() || 'ok';
    if (r === 'ok') return cb(null, status(CONTA), '');
    if (r === 'outra') return cb(null, status('outra@exemplo'), '');
    if (r === 'parado') return cb(null, status(CONTA, 'Stopped'), '');
    return cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', '');
  }
  if (exe.endsWith('powershell.exe')) {
    firewall.push(/Enabled True/.test(args[args.length - 1]) ? 'liga' : 'desliga');
    return cb(null, '', '');
  }
  return cb(new Error(`inesperado: ${file}`), '', '');
};
const existsSync = fs.existsSync;
fs.existsSync = (p) => /tailscale\.exe$/i.test(String(p)) || existsSync(p);

const { createTailscaleGuard } = require('../service/tailscale.js');

test('só a conta autorizada libera o acesso pelo Tailscale', async () => {
  const guard = createTailscaleGuard({ log: () => {}, getExpected: () => CONTA });
  const passos = [
    ['ok', true], ['falha', true], ['falha', true], ['falha', false], // tolera falha curta, não a que continua
    ['ok', true], ['outra', false], ['ok', true], ['parado', false], ['falha', false], ['ok', true],
  ];
  for (const [leitura, liberado] of passos) {
    leituras.push(leitura);
    await guard.tick();
    assert.equal(guard.isAccountOk(), liberado, `leitura "${leitura}"`);
  }
  assert.ok(firewall.includes('liga') && firewall.includes('desliga'));
});
