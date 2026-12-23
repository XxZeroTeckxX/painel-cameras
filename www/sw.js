// Service worker minimo: existe para o navegador permitir "Instalar app" (PWA).
// Nao guarda nada em cache -- o painel e video ao vivo; tudo vem sempre do servidor.
// (Em http:// o navegador nao registra service workers, exceto em localhost; na pratica so no
// endereco https:// do Tailscale e no http://localhost deste PC.)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const offline = () => new Response(
  '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
  + '<meta http-equiv="refresh" content="5"><title>Câmeras</title>'
  + '<body style="background:#0b0d10;color:#e6e9ee;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0">'
  + '<div style="text-align:center">Sem conexão com as câmeras.<br><small>Confira o Wi-Fi/Tailscale. Tentando de novo em 5 s…</small></div>',
  { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
);

self.addEventListener('fetch', (event) => {
  // repassa direto para a rede; servidor fora do ar ou com erro (5xx, ex.: servico reiniciando)
  // => pagina que se recarrega sozinha a cada 5 s (o app nunca fica preso numa pagina de erro)
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).then((r) => (r.status >= 500 ? offline() : r)).catch(offline),
  );
});
