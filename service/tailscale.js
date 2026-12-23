'use strict';
/*
 * Guarda do Tailscale (roda dentro do launcher.js, no servico).
 *
 * O painel so deve ser acessivel pelo Tailscale quando a conta ativa for a
 * configurada em TAILSCALE_CONTA (.env). A cada 10 s le a conta ativa e liga ou
 * desliga as regras de firewall "Cameras-TailscaleBloqueio*" (criadas pelo Instalar.cmd),
 * que bloqueiam o painel (node) e o video (go2rtc) para enderecos do Tailscale (100.64.0.0/10 e fd7a:115c:a1e0::/48).
 * Rede local e este PC nao sao afetados.
 *
 * Na duvida (Tailscale parado, sem login, erro ao ler a conta ou o .env, variavel ausente)
 * as regras ficam LIGADAS (bloqueado).
 * TAILSCALE_CONTA= (presente e vazia) = guarda desativada (regra desligada).
 * Excecao: uma ou duas leituras que FALHAM (o comando do Tailscale nao respondeu,
 * comum com o PC muito ocupado) logo depois de a conta certa ter sido confirmada mantem o acesso
 * por ate ~30 s, para uma falha isolada nao cortar quem esta vendo de fora. Outra conta,
 * Tailscale parado ou falha que continua => bloqueia.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const RULE_NAME = 'Cameras-TailscaleBloqueio';
const TS_EXE = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || ''), timeout });
    });
  });
}

/** Motivo curto de uma falha de run(): tempo esgotado, a 1a linha do erro ou o codigo de saida. */
function failReason(r) {
  if (r.err && (r.err.killed || r.err.signal)) return `tempo esgotado (${Math.round(r.timeout / 1000)} s)`;
  const line = String(r.stderr || '').trim().split(/\r?\n/).find((l) => l.trim());
  if (line) return line.trim().slice(0, 200);
  if (r.err && typeof r.err.code === 'number') return `codigo de saida ${r.err.code}`;
  return 'resposta invalida';
}

/** Conta ativa no Tailscale: { running, state, login, tailnet } ou { error }. */
async function activeAccount() {
  if (!fs.existsSync(TS_EXE)) return { error: 'Tailscale nao instalado' };
  const r = await run(TS_EXE, ['status', '--json', '--peers=false'], 20000);
  let j;
  try { j = JSON.parse(r.stdout); } catch { j = null; }
  if (!j || typeof j !== 'object') return { error: failReason(r), transient: true };
  const uid = j.Self && j.Self.UserID != null ? String(j.Self.UserID) : '';
  const user = (j.User && j.User[uid]) || {};
  return {
    running: j.BackendState === 'Running',
    state: j.BackendState || '?',
    login: String(user.LoginName || '').toLowerCase(),
    tailnet: String((j.CurrentTailnet && j.CurrentTailnet.Name) || '').toLowerCase(),
  };
}

function createTailscaleGuard({ log, getExpected }) {
  let applied = null;     // 'bloqueado' | 'liberado' (estado ja aplicado na regra)
  let busy = false;
  let missingWarned = false;
  const glog = (msg) => log(`[tailscale] ${msg}`);

  // Regras: Cameras-TailscaleBloqueio (go2rtc: video WebRTC) e Cameras-TailscaleBloqueio-Painel
  // (node: painel na porta 80). Ligadas/desligadas juntas; so mexe nas que estao diferentes.
  let failures = 0;
  let retryAt = 0;
  let failedWant = '';
  let lastError = '';
  async function setRule(block) {
    const v = block ? 'True' : 'False';
    const ps = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
      + `$r = @(Get-NetFirewallRule -Name '${RULE_NAME}*' -ErrorAction SilentlyContinue); `
      + 'if ($r.Count -eq 0) { exit 3 }; '
      + `$r | Where-Object { [string]$_.Enabled -ne '${v}' } | Set-NetFirewallRule -Enabled ${v} -ErrorAction Stop`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 60000);
    if (!r.err) {
      if (failures) glog('regras de firewall voltaram a aceitar alteracoes');
      missingWarned = false;
      failures = 0;
      retryAt = 0;
      lastError = '';
      return true;
    }
    // falhou: espera cada vez mais antes de tentar de novo o MESMO estado (30 s, 1, 2... ate 5 min);
    // se a conta mudar nesse meio tempo, tenta na hora (ver tick)
    failures++;
    failedWant = block ? 'bloqueado' : 'liberado';
    retryAt = Date.now() + Math.min(30e3 * 2 ** (failures - 1), 5 * 60e3);
    if (r.err.code === 3) {
      if (!missingWarned) glog(`regras de firewall ${RULE_NAME}* nao existem: rode Instalar.cmd para cria-las`);
      missingWarned = true;
    } else {
      const msg = failReason(r);
      if (msg !== lastError) glog(`nao foi possivel alterar a regra de firewall (${block ? 'ligar' : 'desligar'} o bloqueio): ${msg} (tentando de novo com intervalo crescente)`);
      lastError = msg;
    }
    return false;
  }

  let appliedAt = 0;
  let accountOk = false; // conta autorizada ativa (ou guarda desativada) na ultima leitura
  let confirmedAt = 0;   // ultima leitura que CONFIRMOU a conta autorizada
  let readFailures = 0;  // leituras seguidas em que o comando do Tailscale falhou
  const TOLERATED_READ_FAILURES = 2;

  /** Decide o estado pela conta ativa. Qualquer duvida => bloqueado (ver a excecao no topo). */
  async function evaluate() {
    const raw = getExpected();
    if (raw === null) return { block: true, reason: '.env nao pode ser lido' };
    if (raw === undefined) {
      return { block: true, reason: 'TAILSCALE_CONTA ausente no .env (para desativar a guarda, use TAILSCALE_CONTA= vazio)' };
    }
    const expected = String(raw).trim().toLowerCase();
    if (!expected) return { block: false, ok: true, reason: 'TAILSCALE_CONTA vazia no .env (guarda desativada)' };
    const a = await activeAccount();
    if (a.error) {
      readFailures++;
      if (a.transient && accountOk && readFailures <= TOLERATED_READ_FAILURES && Date.now() - confirmedAt < 60e3) {
        return { block: false, ok: true, reason: `leitura do Tailscale falhou (${a.error}); mantendo a conta confirmada ha pouco` };
      }
      return { block: true, reason: `conta do Tailscale desconhecida (${a.error})` };
    }
    readFailures = 0;
    if (!a.running) return { block: true, reason: `Tailscale ${a.state}` };
    if (a.login === expected || a.tailnet === expected) {
      confirmedAt = Date.now();
      return { block: false, ok: true, reason: `conta ativa ${a.login || a.tailnet}` };
    }
    return { block: true, reason: `conta ativa ${a.login || a.tailnet || '?'} (esperada ${expected})` };
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      let ev;
      try { ev = await evaluate(); } catch (e) { ev = { block: true, reason: `erro: ${e.message}` }; }
      accountOk = !!ev.ok;
      const want = ev.block ? 'bloqueado' : 'liberado';
      // tentativa apos falha so quando o tempo de espera passou, exceto se o estado desejado mudou
      const waiting = Date.now() < retryAt && want === failedWant;
      if (want !== applied) {
        if (!waiting && await setRule(ev.block)) {
          applied = want;
          appliedAt = Date.now();
          glog(`painel ${want} no Tailscale: ${ev.reason}`);
        }
      } else if (!waiting && Date.now() - appliedAt > 5 * 60e3) {
        // reaplica de tempos em tempos: corrige a regra se alguem a mudou por fora
        if (await setRule(ev.block)) appliedAt = Date.now();
      }
    } catch (e) {
      glog(`erro: ${e.message}`);
    } finally {
      busy = false;
    }
  }

  function start() {
    tick();
    setInterval(tick, 10000);
  }

  return { start, tick, isAccountOk: () => accountOk };
}

module.exports = { createTailscaleGuard, activeAccount, RULE_NAME };
