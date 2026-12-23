'use strict';
/*
 * Certificado HTTPS do painel para a rede local (roda dentro do launcher.js).
 *
 * O Tailscale emite (Let's Encrypt) um certificado valido para o nome deste PC na tailnet
 * (ex.: meu-pc.exemplo.ts.net). Este modulo pede esse certificado com
 * `tailscale cert`, guarda em config\tls\ e avisa o proxy, que passa a atender HTTPS
 * tambem no IP da rede local. Com o roteador resolvendo esse nome para o IP local,
 * outros aparelhos de casa (sem Tailscale) abrem https://<nome> e podem instalar o app.
 *
 * - So pede certificado com a conta autorizada do Tailscale ativa (TAILSCALE_CONTA):
 *   nunca na rede Tailscale de outra conta
 * - Ao iniciar, ja usa o certificado guardado (HTTPS no ar mesmo antes do Tailscale subir)
 * - Renova a cada 12 h (o tailscale so troca o certificado perto do vencimento); se falhar,
 *   tenta de novo a cada 2 min ate conseguir
 * - config\tls\ (chave privada) legivel so para SYSTEM e Administradores
 * - Confere se certificado e chave combinam antes de usar; avisa se faltar pouco para vencer
 * - Nome: CAMERAS_HTTPS_NOME no .env, ou o nome do PC na tailnet (automatico)
 */

const fs = require('fs');
const tls = require('tls');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const TS_EXE = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
const RENEW_MS = 12 * 3600e3;
const RETRY_MS = 2 * 60e3;

function run(file, args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** Certificado + chave validos e combinando? Devolve { name, validTo } ou lanca erro. */
function inspect(cert, key) {
  tls.createSecureContext({ cert, key }); // lanca se a chave nao for deste certificado
  const x = new crypto.X509Certificate(cert);
  const cn = /CN=([^\n,]+)/.exec(x.subject);
  return { name: cn ? cn[1].trim().toLowerCase() : '', validTo: new Date(x.validTo) };
}

function createTlsManager({ root, log, getName, onChange, isAccountOk = () => true }) {
  const tlog = (m) => log(`[https] ${m}`);
  const dir = path.join(root, 'config', 'tls');
  const certFile = path.join(dir, 'painel.crt');
  const keyFile = path.join(dir, 'painel.key');
  let current = null; // { cert, key, name } anunciado ao proxy
  let lastMsg = '';
  let dirLocked = false;
  const once = (msg) => { if (msg !== lastMsg) { lastMsg = msg; tlog(msg); } };

  async function tailnetName() {
    const r = await run(TS_EXE, ['status', '--json', '--peers=false'], 15000);
    try {
      const j = JSON.parse(r.stdout);
      return String((j && j.Self && j.Self.DNSName) || '').replace(/\.$/, '').toLowerCase();
    } catch { return ''; }
  }

  /** Pasta da chave: so SYSTEM e Administradores (arquivos novos ja nascem restritos). */
  async function lockDir() {
    if (dirLocked) return;
    const r = await run('icacls.exe', [dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], 30000);
    if (r.err) once(`aviso: nao foi possivel restringir ${dir} (${(r.stderr || r.err.message).trim().split(/\r?\n/)[0]})`);
    else dirLocked = true;
  }

  function announce(cert, key, info) {
    current = { cert, key, name: info.name };
    onChange({ cert, key, name: info.name });
    const days = Math.floor((info.validTo - Date.now()) / 864e5);
    if (days < 14) tlog(`AVISO: o certificado de ${info.name} vence em ${days} dia(s) (${info.validTo.toISOString().slice(0, 10)}); renovacao automatica nao esta funcionando?`);
  }

  /** Usa o certificado ja guardado (se valido), para o HTTPS subir sem esperar o Tailscale. */
  function useCached() {
    if (current || !fs.existsSync(certFile) || !fs.existsSync(keyFile)) return;
    try {
      const cert = fs.readFileSync(certFile);
      const key = fs.readFileSync(keyFile);
      const info = inspect(cert, key);
      if (info.validTo <= Date.now()) { once(`certificado guardado de ${info.name} ja venceu; aguardando um novo`); return; }
      announce(cert, key, info);
      tlog(`usando o certificado guardado de ${info.name} (vence ${info.validTo.toISOString().slice(0, 10)})`);
    } catch (e) {
      once(`certificado guardado invalido (${e.message}); aguardando um novo`);
    }
  }

  /** true = certificado em dia; false = tentar de novo em breve. */
  async function renew() {
    useCached();
    if (!fs.existsSync(TS_EXE)) { once('Tailscale nao instalado; HTTPS sem renovacao'); return true; }
    if (!isAccountOk()) { once('aguardando a conta autorizada do Tailscale ficar ativa para renovar o certificado'); return false; }
    const name = String(getName() || '').trim().toLowerCase() || await tailnetName();
    if (!name || !name.endsWith('.ts.net')) {
      once('nome do PC no Tailscale indisponivel (Tailscale desconectado?); HTTPS na rede local aguardando');
      return false;
    }
    fs.mkdirSync(dir, { recursive: true });
    await lockDir();
    const tmpCert = `${certFile}.novo`;
    const tmpKey = `${keyFile}.novo`;
    const r = await run(TS_EXE, ['cert', '--cert-file', tmpCert, '--key-file', tmpKey, name]);
    try {
      if (r.err || !fs.existsSync(tmpCert) || !fs.existsSync(tmpKey)) {
        const msg = (r.stderr || (r.err && r.err.message) || 'sem arquivos').trim().split(/\r?\n/)[0];
        once(`nao foi possivel obter o certificado de ${name}: ${msg}`);
        return false;
      }
      const cert = fs.readFileSync(tmpCert);
      const key = fs.readFileSync(tmpKey);
      let info;
      try { info = inspect(cert, key); } catch (e) { once(`certificado recebido invalido (${e.message})`); return false; }
      const changed = !current || !current.cert.equals(cert) || current.name !== info.name;
      if (changed) {
        // guarda no disco (o proxy usa a copia em memoria; se a gravacao falhar, o HTTPS segue no ar)
        try {
          fs.renameSync(tmpKey, keyFile);
          fs.renameSync(tmpCert, certFile);
        } catch (e) { once(`aviso: certificado novo em uso, mas nao foi possivel grava-lo (${e.message})`); }
        announce(cert, key, info);
        tlog(`certificado de ${info.name} pronto (vence ${info.validTo.toISOString().slice(0, 10)})`);
      }
      lastMsg = '';
      return true;
    } finally {
      for (const f of [tmpCert, tmpKey]) { try { fs.unlinkSync(f); } catch { /* ja movido */ } }
    }
  }

  return {
    start() {
      const tick = async () => {
        let ok = false;
        try { ok = await renew(); } catch (e) { tlog(`erro: ${e.message}`); }
        setTimeout(tick, ok ? RENEW_MS : RETRY_MS);
      };
      tick();
    },
  };
}

module.exports = { createTlsManager };
