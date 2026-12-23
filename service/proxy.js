'use strict';
/*
 * Porteiro do painel (roda dentro do launcher.js).
 *
 * O go2rtc escuta so em 127.0.0.1; este proxy atende a rede (porta CAMERAS_PORT) e
 * so deixa passar o que o painel usa:
 *   - arquivos do painel (GET/HEAD fora de /api/)
 *   - /api/ws?src=<camera cadastrada>  (video; qualquer outro parametro e descartado)
 *   - /api/hls/...                      (HLS para iPhone antigo; usa id de sessao, nao fonte)
 *   - /api/presenca                     (respondido aqui mesmo: quantos aparelhos estao vendo)
 *   - /api/perfil                       (respondido aqui mesmo: "maximo" ou "leve", ver abaixo)
 * Duas versoes de cada camera: o navegador DESTE PC (http://localhost) recebe a
 * versao "maximo" (o "max" do cameras.json: resolucao e quadros/s originais, convertida na placa
 * com quadro-chave curto); qualquer outro aparelho (rede da casa, Tailscale, celular ou PC)
 * recebe a versao "leve" (o "id": 720p, quadros/s originais, quadro-chave a cada 2 s, teto de
 * taxa). Detalhes em config\go2rtc.yaml. Quem decide e este porteiro, pelo endereco de quem
 * conecta; o aparelho nunca escolhe o nome do fluxo.
 * Motivo: o go2rtc aceita /api/ws?src=<url>&name=<camera>, que TROCA a fonte de uma
 * camera existente (video falso) ou faz o servidor acessar enderecos arbitrarios.
 * Sem login no painel, isso ficaria aberto para qualquer aparelho da rede.
 *
 * Cuidados:
 *   - WebSocket: o tunel so e aberto depois de o go2rtc responder "101" (aceitou o video).
 *     Antes disso nada do cliente chega ao go2rtc; qualquer outra resposta fecha a conexao.
 *     (Assim um pedido de upgrade invalido nunca abre caminho para um pedido sem filtro.)
 *   - So repassa cabecalhos necessarios; caminho decodificado antes de conferir (/%61pi/...).
 *   - Cabecalho Host conferido (protecao contra "DNS rebinding": um site qualquer aberto num
 *     aparelho da casa nao consegue puxar o video): aceita IPs deste PC, localhost, nomes
 *     curtos (meu-pc), *.ts.net, *.local e os nomes do .env (CAMERAS_DNS_NOME, CAMERAS_HTTPS_NOME).
 *   - Origem do WebSocket: o go2rtc recusa (403) video pedido por pagina de outro site
 *     (cabecalho Origin diferente do Host).
 *   - Tailscale Serve (https://<pc>.ts.net, chega aqui pelo 127.0.0.1): recusado enquanto a guarda
 *     do Tailscale nao confirmar a conta autorizada. As regras de firewall da guarda
 *     nao alcancam esse caminho, porque ele nao vem de um IP 100.x.
 *   - Login opcional (CAMERAS_USER/PASSWORD): o cabecalho Authorization tambem vai no pedido de
 *     WebSocket (sem ele o video falharia com o login ligado).
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const http = require('http');
const https = require('https');
const path = require('path');
const { pipeline } = require('stream');

// cabecalhos que nao passam adiante (sao da conexao, nao do pedido)
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', 'expect']);
// unicos cabecalhos repassados no pedido de WebSocket
// (authorization: login opcional do painel, CAMERAS_USER/CAMERAS_PASSWORD; o go2rtc confere)
const WS_HEADERS = new Set(['host', 'origin', 'user-agent', 'sec-websocket-key', 'sec-websocket-version',
  'sec-websocket-extensions', 'sec-websocket-protocol', 'accept-language', 'pragma', 'cache-control', 'authorization']);

function createProxy({ root, log, port, upstreamPort, httpsPort = 443, getHostNames = () => [], presenceTtlMs = 40e3,
  isTailscaleOk = () => true }) {
  const CAMERAS_FILE = path.join(root, 'www', 'cameras.json');
  const plog = (msg) => log(`[painel] ${msg}`);
  let ids = new Set();
  let maxOf = new Map(); // id da camera -> fluxo da versao "maximo" (so para este PC)
  let idsMtime = 0;

  /** Cameras cadastradas (www\cameras.json), relido quando o arquivo muda. */
  function cameraIds() {
    try {
      const mtime = fs.statSync(CAMERAS_FILE).mtimeMs;
      if (mtime !== idsMtime) {
        const list = JSON.parse(fs.readFileSync(CAMERAS_FILE, 'utf8'));
        ids = new Set(list.map((c) => String(c.id)));
        maxOf = new Map(list.filter((c) => c.max && /^[\w-]+$/.test(String(c.max))).map((c) => [String(c.id), String(c.max)]));
        idsMtime = mtime;
      }
    } catch (e) {
      plog(`aviso: nao foi possivel ler ${CAMERAS_FILE}: ${e.message}`);
    }
    return ids;
  }

  // ---------------------------------------------------------------- nome de acesso (Host)
  let localAddrs = new Set();
  let localAddrsAt = 0;
  function isLocalAddress(ip) {
    if (/^127\./.test(ip) || ip === '::1') return true;
    if (Date.now() - localAddrsAt > 30e3) {
      const s = new Set();
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) s.add(String(a.address).toLowerCase().replace(/%.*$/, ''));
      }
      localAddrs = s;
      localAddrsAt = Date.now();
    }
    return localAddrs.has(ip.toLowerCase());
  }

  function hostAllowed(hostHeader) {
    let h = String(hostHeader || '').trim().toLowerCase();
    if (!h) return false;
    if (h.startsWith('[')) {
      const i = h.indexOf(']');
      if (i < 0) return false;
      h = h.slice(1, i);
    } else if (h.indexOf(':') === h.lastIndexOf(':')) {
      h = h.replace(/:\d*$/, '');
    }
    h = h.replace(/\.$/, '');
    if (!h) return false;
    if (net.isIP(h)) return isLocalAddress(h);
    if (h === 'localhost' || !h.includes('.')) return true;
    if (h.endsWith('.ts.net') || h.endsWith('.local')) return true;
    return getHostNames().some((n) => n && String(n).trim().toLowerCase().replace(/\.$/, '') === h);
  }

  /**
   * O pedido vem do navegador DESTE PC? (versao "maximo")
   * - conexao de 127.0.0.1/::1 ou de um IP do proprio PC;
   * - pelo nome local (localhost ou um IP do proprio PC) — o Tailscale Serve tambem conecta pelo
   *   127.0.0.1, mas com o nome *.ts.net;
   * - sem cabecalhos de repasse (X-Forwarded-For, Forwarded, Tailscale-User-*).
   * Na duvida, "leve": nunca manda a versao pesada para fora.
   */
  function isThisPc(req) {
    const h = req.headers;
    if (h['x-forwarded-for'] || h.forwarded || h['x-real-ip'] || h['tailscale-user-login'] || h['tailscale-user-name']) return false;
    const ra = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (!ra || !isLocalAddress(ra)) return false;
    let host = String(h.host || '').trim().toLowerCase();
    if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
    else if (host.indexOf(':') === host.lastIndexOf(':')) host = host.replace(/:\d*$/, '');
    return host === 'localhost' || (net.isIP(host) > 0 && isLocalAddress(host));
  }

  /**
   * Pedido que chegou pelo Tailscale Serve (https://<pc>.ts.net)? O tailscaled conecta pelo
   * 127.0.0.1 com o nome *.ts.net (e, para usuarios da tailnet, Tailscale-User-*). Na rede local o
   * nome *.ts.net chega pelo IP da placa (HTTPS deste porteiro), nao pelo 127.0.0.1.
   */
  function viaTailscaleServe(req) {
    const ra = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (!/^127\./.test(ra) && ra !== '::1') return false;
    const h = req.headers;
    if (h['tailscale-user-login'] || h['tailscale-user-name']) return true;
    const host = String(h.host || '').trim().toLowerCase().replace(/:\d*$/, '').replace(/\.$/, '');
    return host.endsWith('.ts.net');
  }
  /** Pelo Tailscale Serve so com a conta autorizada ativa (mesma regra da guarda do firewall). */
  const serveBlocked = (req) => viaTailscaleServe(req) && !isTailscaleOk();

  /** Caminho ja decodificado (para conferir); null se for estranho. */
  function cleanPath(u) {
    if (/%(2f|5c|00)/i.test(u.pathname)) return null;
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { return null; }
    if (p.includes('\\') || p.includes('\0')) return null;
    return p;
  }

  // ---------------------------------------------------------------- HTTP

  function deny(res, code) {
    const text = { 400: 'pedido invalido', 403: 'nao permitido', 404: 'nao encontrado', 405: 'metodo nao permitido', 502: 'servico indisponivel' };
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text[code] || 'erro');
  }

  function forward(req, res, pathAndQuery) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    const up = http.request({
      host: '127.0.0.1', port: upstreamPort, method: req.method, path: pathAndQuery, headers, timeout: 30000,
    }, (upRes) => {
      const out = { ...upRes.headers };
      delete out.connection;
      delete out['keep-alive'];
      // painel sempre revalidado: telas abertas pegam atualizacoes (go2rtc nao manda Cache-Control)
      if (!pathAndQuery.startsWith('/api/')) out['cache-control'] = 'no-cache';
      out['x-content-type-options'] = 'nosniff';
      res.writeHead(upRes.statusCode || 502, out);
      // se um dos lados cair no meio, encerra o outro (nada fica pendurado)
      pipeline(upRes, res, () => {});
    });
    up.on('timeout', () => up.destroy(new Error('tempo esgotado')));
    up.on('error', () => {
      if (res.headersSent) { res.destroy(); return; }
      if (pathAndQuery.startsWith('/api/')) { deny(res, 502); return; }
      // go2rtc reiniciando (boot, troca de IP): pagina que se recarrega sozinha (TV/celular nao ficam presos)
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5' });
      res.end('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        + '<meta http-equiv="refresh" content="5"><title>Câmeras</title>'
        + '<body style="background:#0b0d10;color:#e6e9ee;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0">'
        + '<div style="text-align:center">Serviço das câmeras reiniciando…<br><small>Tentando de novo em 5 s</small></div>');
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.end(); // GET/HEAD: sem corpo
  }

  // ---------------------------------------------------------------- quem esta vendo (olho no topo)
  // Cada painel aberto e visivel avisa a cada 15 s: /api/presenca?aparelho=<id>&aba=<id>.
  // O id do aparelho fica guardado no navegador; a conta e de aparelhos diferentes (duas abas
  // no mesmo aparelho = 1). Tela escondida/fechada manda &sair=1; quem some sem avisar
  // (celular sem rede) sai da conta depois de presenceTtlMs. So na memoria, nada vai para disco.
  const PRESENCE_ID = /^[0-9a-f]{16,40}$/;
  const PRESENCE_MAX = 500; // limite de abas lembradas (protecao contra excesso)
  const presence = new Map(); // aba -> { aparelho, at }

  function presenceCount(now) {
    const devices = new Set();
    for (const [tab, v] of presence) {
      if (now - v.at > presenceTtlMs) presence.delete(tab); else devices.add(v.aparelho);
    }
    return devices.size;
  }

  function onPresence(req, res, u) {
    const now = Date.now();
    const device = u.searchParams.get('aparelho') || '';
    const tab = u.searchParams.get('aba') || '';
    if (PRESENCE_ID.test(device) && PRESENCE_ID.test(tab)) {
      if (u.searchParams.get('sair') === '1') {
        presence.delete(tab);
      } else {
        if (!presence.has(tab)) presenceCount(now); // tira os vencidos antes de conferir o limite
        if (presence.has(tab) || presence.size < PRESENCE_MAX) presence.set(tab, { aparelho: device, at: now });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ aparelhos: presenceCount(now) }));
  }

  function onRequest(req, res) {
    let u;
    try { u = new URL(req.url, 'http://painel'); } catch { return deny(res, 400); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 405);
    if (!hostAllowed(req.headers.host)) return deny(res, 403);
    if (serveBlocked(req)) return deny(res, 403);
    const p = cleanPath(u);
    if (p === null) return deny(res, 400);
    if (p === '/api/presenca') return onPresence(req, res, u);
    if (p === '/api/perfil') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ perfil: isThisPc(req) ? 'maximo' : 'leve' }));
    }
    if (p.startsWith('/api/hls/')) return forward(req, res, u.pathname + u.search);
    if (p.startsWith('/api')) return deny(res, 404);
    return forward(req, res, u.pathname + u.search);
  }

  // ---------------------------------------------------------------- WebSocket (video)

  function onUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (status) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => socket.destroy(), 2000).unref();
    };
    let u;
    try { u = new URL(req.url, 'http://painel'); } catch { return refuse('400 Bad Request'); }
    const src = u.searchParams.get('src') || '';
    // pedido de WebSocket de verdade: GET, sem corpo, com as chaves do protocolo
    const hasBody = (req.headers['content-length'] && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'];
    const isWebSocket = req.method === 'GET' && !hasBody
      && String(req.headers.upgrade || '').toLowerCase() === 'websocket'
      && /^[A-Za-z0-9+/]{22}==$/.test(String(req.headers['sec-websocket-key'] || ''))
      && String(req.headers['sec-websocket-version'] || '') === '13';
    if (!isWebSocket || cleanPath(u) !== '/api/ws' || !cameraIds().has(src) || !hostAllowed(req.headers.host)
      || serveBlocked(req)) {
      return refuse('403 Forbidden');
    }

    socket.pause(); // nada do cliente segue ate o go2rtc aceitar
    // (o Node pode entregar um "Duplex" sem estes metodos em casos especiais)
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 30e3); // celular que sumiu no meio do video
    const early = head && head.length ? Buffer.from(head) : null;
    const up = net.connect(upstreamPort, '127.0.0.1');
    up.setNoDelay(true);
    up.setKeepAlive(true, 30e3);
    const kill = () => { socket.destroy(); up.destroy(); };
    up.on('error', kill);
    socket.on('error', kill);
    up.on('close', kill);
    socket.on('close', kill);

    // versao da camera: "maximo" (fluxo do campo "max") so para o navegador deste PC
    const stream = (isThisPc(req) && maxOf.get(src)) || src;
    up.on('connect', () => {
      let lines = `GET /api/ws?src=${encodeURIComponent(stream)} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (WS_HEADERS.has(req.rawHeaders[i].toLowerCase())) lines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      up.write(`${lines}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    });

    // espera o cabecalho da resposta do go2rtc: so "101" vira tunel
    let resp = Buffer.alloc(0);
    const onData = (d) => {
      resp = Buffer.concat([resp, d]);
      const end = resp.indexOf('\r\n\r\n');
      if (end < 0) { if (resp.length > 16384) kill(); return; }
      up.pause();
      up.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 101 /.test(resp.subarray(0, 16).toString('latin1'))) {
        socket.end(resp.subarray(0, end + 4));
        up.destroy();
        setTimeout(() => socket.destroy(), 2000).unref();
        return;
      }
      socket.write(resp); // 101 + o que ja veio de video
      if (early) up.write(early);
      up.pipe(socket);
      socket.pipe(up);
      socket.resume();
    };
    up.on('data', onData);
  }

  const server = http.createServer(onRequest);
  server.on('upgrade', onUpgrade);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  // ---------------------------------------------------------------- HTTPS na rede local
  // Atende https://<nome do PC na tailnet> nos IPs da rede local (o Tailscale ja atende
  // esse nome nos IPs dele, via "tailscale serve"). Certificado vem do tls.js.
  const httpsServers = new Map(); // ip -> server
  const httpsErrors = new Map(); // ip -> ultimo erro registrado (evita repetir no log a cada 30 s)
  let tlsCreds = null;
  let httpsSync = null;

  function lanIPv4s() {
    const ips = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        const [o1, o2] = a.address.split('.').map(Number);
        if (o1 === 169 && o2 === 254) continue;
        if (o1 === 100 && o2 >= 64 && o2 <= 127) continue; // Tailscale: atendido pelo tailscaled
        ips.push(a.address);
      }
    }
    return ips;
  }

  function syncHttps() {
    if (!tlsCreds) return;
    const want = lanIPv4s();
    for (const [ip, srv] of httpsServers) {
      if (!want.includes(ip)) { srv.close(); httpsServers.delete(ip); }
    }
    for (const ip of want) {
      if (httpsServers.has(ip)) continue;
      let srv;
      try {
        srv = https.createServer({ cert: tlsCreds.cert, key: tlsCreds.key }, onRequest);
      } catch (e) {
        plog(`HTTPS indisponivel: certificado invalido (${e.message})`);
        return;
      }
      srv.on('upgrade', onUpgrade);
      srv.keepAliveTimeout = 65000;
      srv.headersTimeout = 70000;
      srv.on('error', (e) => {
        if (httpsErrors.get(ip) !== e.code) plog(`HTTPS em ${ip}:${httpsPort} indisponivel (${e.message}); tentando de novo a cada 30s`);
        httpsErrors.set(ip, e.code);
        try { srv.close(); } catch { /* nao chegou a abrir */ }
        if (httpsServers.get(ip) === srv) httpsServers.delete(ip);
      });
      srv.listen(httpsPort, ip, () => {
        httpsErrors.delete(ip);
        plog(`HTTPS em ${ip}:${httpsPort} (https://${tlsCreds.name}/)`);
      });
      httpsServers.set(ip, srv);
    }
  }

  /** Chamado pelo tls.js quando o certificado fica pronto ou e renovado. */
  function setTls(creds) {
    tlsCreds = creds;
    for (const srv of httpsServers.values()) {
      try { srv.setSecureContext({ cert: creds.cert, key: creds.key }); } catch (e) { plog(`erro ao trocar certificado: ${e.message}`); }
    }
    syncHttps();
    if (!httpsSync) httpsSync = setInterval(syncHttps, 30000);
  }

  let retryTimer = null;
  function listen() {
    server.once('error', (e) => {
      plog(`ERRO ao abrir a porta ${port}: ${e.message}; tentando de novo em 30s`);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(listen, 30000);
    });
    server.listen(port, () => {
      server.removeAllListeners('error');
      server.on('error', (e) => plog(`erro: ${e.message}`));
      plog(`atendendo na porta ${port} (go2rtc interno em 127.0.0.1:${upstreamPort})`);
    });
  }

  return { start: listen, setTls, close: () => server.close() };
}

module.exports = { createProxy };
