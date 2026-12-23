import { VideoRTC } from './video-rtc.js';

/** Sem quadros novos por este tempo => "sem sinal" e reconecta. */
const STALL_MS = 20000;
/** Tempo maximo para o primeiro quadro (algumas cameras demoram a abrir o RTSP). */
const FIRST_FRAME_MS = 45000;

class CameraView extends VideoRTC {
  constructor() {
    super();
    this.media = 'video';           // as cameras nao tem audio util; economiza banda
    this.lastProgress = 0;
    this.lastTime = -1;
    this.lastFrames = -1;
    this.watchdog = 0;
    this.status = 'connecting';
  }

  oninit() {
    super.oninit();
    this.video.controls = false;
    this.video.muted = true;
    this.video.style.objectFit = 'contain';
    this.video.addEventListener('playing', () => this.markProgress());
  }

  onconnect() {
    const started = super.onconnect();
    if (started) {
      // conexao nova: o go2rtc pode reabrir a camera do zero, entao vale o prazo do 1o quadro
      // (sem isso, camera lenta para abrir ficava reiniciando a cada 20 s para sempre)
      this.everLive = false;
      this.lastFrames = -1;
      this.lastTime = -1;
      this.lastProgress = Date.now();
      if (this.status !== 'error') this.setStatus('connecting');
      if (!this.watchdog) this.watchdog = setInterval(() => this.check(), 2000);
    }
    return started;
  }

  ondisconnect() {
    super.ondisconnect();
    clearInterval(this.watchdog);
    this.watchdog = 0;
  }

  onopen() {
    const modes = super.onopen();
    this.onmessage['ui'] = (msg) => {
      if (msg.type !== 'error') return;
      // O VideoRTC fecha o WebRTC quando o servidor recusa a oferta, mas deixa this.pc preenchido;
      // com isso o onconnect() recusaria todas as reconexoes futuras (camera "presa" em sem sinal).
      if (String(msg.value).includes('webrtc/offer') && this.pc) {
        this.pc = null;
        this.pcState = WebSocket.CLOSED;
      }
      if (this.status !== 'live') this.setStatus('error', msg.value);
    };
    return modes;
  }

  markProgress() {
    if (!this.video || !this.video.videoWidth) return; // sem quadro decodificado ainda
    this.lastProgress = Date.now();
    this.everLive = true;
    this.setStatus('live');
  }

  /** Nova tentativa: fecha o que estiver aberto e reconecta. */
  restart() {
    if (this.pc) {
      try { this.pc.close(); } catch { /* ja fechado */ }
      this.pc = null;
      this.pcState = WebSocket.CLOSED;
    }
    if (this.ws) {
      this.ws.close(); // -> onclose() do VideoRTC agenda onconnect()
      return;
    }
    // Sem WebSocket: pode haver uma reconexao agendada que ja falhou (ou falharia).
    // Cancela e reconecta agora, de forma deterministica.
    clearTimeout(this.reconnectTID);
    this.reconnectTID = 0;
    this.wsState = WebSocket.CLOSED;
    this.onconnect();
  }

  check() {
    if (document.hidden || !this.video || !this.isConnected) return;
    // No WebRTC o currentTime anda mesmo sem quadros: usa a contagem de quadros quando existir
    const q = this.video.getVideoPlaybackQuality ? this.video.getVideoPlaybackQuality() : null;
    const frames = q ? q.totalVideoFrames : -1;
    const t = this.video.currentTime;
    const advanced = q ? frames > 0 && frames !== this.lastFrames : t > 0 && t !== this.lastTime;
    if (advanced && this.video.videoWidth > 0) {
      this.lastFrames = frames;
      this.lastTime = t;
      this.markProgress();
      return;
    }
    const idle = Date.now() - this.lastProgress;
    const limit = this.everLive ? STALL_MS : FIRST_FRAME_MS;
    if (idle > limit) {
      this.setStatus('error');
      this.lastFrames = -1;
      this.lastTime = -1;
      this.lastProgress = Date.now();
      this.restart();
    } else if (this.status === 'live' && idle > 5000) {
      this.setStatus('connecting');
    }
  }

  setStatus(status, detail = '') {
    this.status = status;
    this.dispatchEvent(new CustomEvent('camstatus', { bubbles: true, detail: { status, detail } }));
  }
}
customElements.define('camera-view', CameraView);

// ------------------------------------------------------------------ pagina

const grid = document.getElementById('grid');
const summary = document.getElementById('summary');
const tiles = new Map();
const STATUS_TEXT = { connecting: 'conectando…', live: 'ao vivo', error: 'sem sinal' };

function wsUrl(id) {
  const base = location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '');
  return base.replace(/^http/, 'ws') + 'api/ws?src=' + encodeURIComponent(id);
}

function updateSummary() {
  let live = 0;
  tiles.forEach((t) => { if (t.dataset.status === 'live') live++; });
  summary.querySelector('.n').textContent = `${live}/${tiles.size}`; // "ao vivo" fica no index.html
  summary.title = `${live} de ${tiles.size} câmeras ao vivo`;
}

/** Icone de tela cheia (traco um pouco mais grosso), o mesmo do botao do topo. */
const FS_ICON = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
  + '<path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" stroke-width="2.6"/></svg>';

function buildTile(cam) {
  const tile = document.createElement('figure');
  tile.className = 'tile';
  tile.dataset.id = cam.id;
  tile.dataset.status = 'connecting';
  tile.innerHTML = `
    <figcaption>
      <span class="dot"></span>
      <span class="name"></span>
      <span class="state">conectando…</span>
    </figcaption>
    <button class="fs" title="Tela cheia" aria-label="Tela cheia">${FS_ICON}</button>`;
  tile.querySelector('.name').textContent = cam.nome;
  // teclado/controle remoto: Tab chega na camera, Enter amplia
  tile.tabIndex = 0;
  tile.setAttribute('role', 'button');
  tile.setAttribute('aria-label', `${cam.nome}: ampliar`);
  tile.addEventListener('keydown', (ev) => {
    if (ev.target !== tile || (ev.key !== 'Enter' && ev.key !== ' ')) return;
    ev.preventDefault();
    toggleFocus(cam.id);
  });

  const view = document.createElement('camera-view');
  tile.prepend(view);
  view.src = wsUrl(cam.id);

  tile.addEventListener('camstatus', (ev) => {
    tile.dataset.status = ev.detail.status;
    tile.querySelector('.state').textContent = STATUS_TEXT[ev.detail.status] || '';
    tile.title = ev.detail.detail || tile.dataset.perf || '';
    updateSummary();
  });
  tile.addEventListener('click', (ev) => {
    if (ev.target.closest('.fs')) return;
    toggleFocus(cam.id);
  });
  const fs = tile.querySelector('.fs');
  // iPhone: nao ha tela cheia de elemento; usa o player de tela cheia do proprio video
  const canElementFs = document.fullscreenEnabled && tile.requestFullscreen;
  fs.hidden = !canElementFs && !HTMLVideoElement.prototype.webkitEnterFullscreen;
  fs.addEventListener('click', () => {
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    if (canElementFs) { tile.requestFullscreen().catch(() => {}); return; }
    const video = view.querySelector('video');
    try { video && video.webkitEnterFullscreen && video.webkitEnterFullscreen(); } catch { /* sem suporte */ }
  });
  return tile;
}

// ------------------------------------------------------------------ layout

const mainEl = document.querySelector('main');
const ASPECT = 16 / 9;
let focusId = '';
let order = []; // ids na ordem de desempenho (www/status.json, gerado pelo monitor)
let pinned = []; // ids com posicao fixa ("fixo" no cameras.json): sempre primeiro, nessa ordem
let perf = {};  // desempenho medido por camera

/** Todas as divisoes de n cameras em linhas, com as linhas de cima nunca tendo mais cameras. */
function rowSplits(n) {
  const out = [];
  const rec = (left, min, acc) => {
    if (!left) { out.push(acc); return; }
    for (let k = min; k <= left; k++) rec(left - k, k, [...acc, k]);
  };
  rec(n, 1, []);
  return out;
}

/**
 * Layout eficiente: linhas justificadas (cada linha ocupa a largura toda), com menos
 * cameras -- portanto maiores -- nas linhas de cima, onde ficam as de melhor desempenho.
 * Escolhe a divisao que mais aproveita a tela sem rolagem; se nao couber na altura, reduz
 * tudo por igual. Celular em pe: uma por linha, na largura total, com rolagem.
 */
function planLayout(n, W, H, gap) {
  if (n > 1 && W < 600 && H > W) {
    return { scroll: true, rows: Array.from({ length: n }, () => ({ k: 1, w: W })) };
  }
  let best = null;
  for (const split of rowSplits(n)) {
    const widths = split.map((k) => (W - gap * (k - 1)) / k);
    const heights = widths.map((w) => w / ASPECT);
    const sumH = heights.reduce((a, b) => a + b, 0);
    const scale = Math.min(1, (H - gap * (split.length - 1)) / sumH);
    if (scale <= 0) continue;
    const area = split.reduce((a, k, i) => a + k * widths[i] * heights[i], 0) * scale * scale;
    // leve preferencia por tamanhos parecidos entre linhas
    const evenness = Math.min(...widths) / Math.max(...widths);
    const value = area * (0.9 + 0.1 * evenness);
    if (!best || value > best.value) {
      best = { value, rows: split.map((k, i) => ({ k, w: Math.floor(widths[i] * scale) })) };
    }
  }
  return { scroll: false, rows: best ? best.rows : [{ k: n, w: 160 }] };
}

function visibleTiles() {
  if (focusId && tiles.has(focusId)) return [tiles.get(focusId)];
  // fixas primeiro; as demais na ordem de desempenho (e as que o monitor nao conhece no fim)
  const ids = [...pinned, ...order, ...tiles.keys()]
    .filter((id, i, all) => tiles.has(id) && all.indexOf(id) === i);
  return ids.map((id) => tiles.get(id));
}

function layout() {
  // uma camera em tela cheia: mover o elemento na pagina tiraria ela da tela cheia.
  // O layout e refeito ao sair (evento fullscreenchange).
  if (document.fullscreenElement && document.fullscreenElement.classList.contains('tile')) return;
  const list = visibleTiles();
  const cs = getComputedStyle(mainEl);
  const gap = parseFloat(getComputedStyle(grid).rowGap) || 0;
  const W = mainEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const H = mainEl.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (W <= 0 || H <= 0 || !list.length) return;

  const plan = planLayout(list.length, W, H, gap);
  document.body.classList.toggle('scroll', plan.scroll);

  // 1) posiciona cada camera na sua linha, movendo so o que mudou de lugar
  //    (mover dentro da pagina nao derruba o video)
  let idx = 0;
  plan.rows.forEach((row, r) => {
    let rowEl = grid.children[r];
    if (!rowEl) { rowEl = document.createElement('div'); rowEl.className = 'row'; grid.appendChild(rowEl); }
    for (let j = 0; j < row.k; j++) {
      const tile = list[idx++];
      tile.style.width = `${Math.max(120, row.w)}px`;
      if (rowEl.children[j] !== tile) rowEl.insertBefore(tile, rowEl.children[j] || null);
    }
  });
  // 2) so depois remove sobras: cameras ocultas (modo uma camera) e linhas a mais
  tiles.forEach((tile) => { if (!list.includes(tile) && tile.isConnected) tile.remove(); });
  while (grid.children.length > plan.rows.length) grid.lastElementChild.remove();
}

/** Ordem e desempenho publicados pelo monitor a cada verificacao automatica. */
async function loadStatus() {
  try {
    const st = await fetch('status.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null));
    if (!st || !Array.isArray(st.ordem)) return;
    perf = st.cameras || {};
    tiles.forEach((tile, id) => {
      const p = perf[id];
      tile.dataset.perf = p && p.status === 'ok'
        ? `${p.resolucao || ''} · ${p.fps} fps · abre em ${p.abertura_s}s` : '';
    });
    if (st.ordem.join() !== order.join()) {
      order = st.ordem;
      layout();
    }
  } catch { /* sem status ainda: mantem a ordem do cameras.json */ }
}

/**
 * Modo "uma camera": as demais saem da pagina (e param de transmitir apos 5 s).
 * Ao ampliar cria uma entrada no historico: o "Voltar" do celular/navegador sai do zoom
 * (em vez de fechar o app).
 */
let focusPushed = false;
function setFocus(id, fromHistory = false) {
  const prev = focusId;
  focusId = id;
  document.body.classList.toggle('focus', !!id);
  if (!fromHistory) {
    const url = new URL(location.href);
    if (id) url.searchParams.set('cam', id); else url.searchParams.delete('cam');
    if (id && !prev) { history.pushState({ foco: id }, '', url); focusPushed = true; }
    else history.replaceState(id ? { foco: id } : null, '', url);
  }
  document.getElementById('back').hidden = !id;
  layout();
  ajustaBarra();
}

/**
 * Camera ampliada no celular: o botao "Todas" entra na barra de cima e a data e a
 * hora invadiam os icones. Os icones ficam sempre; do lado esquerdo sai so o que nao couber,
 * nesta ordem: o "x/n", os segundos, a data, a hora e, por ultimo, o texto "Todas" (a seta
 * fica). Fora do modo ampliado nada muda (as regras de largura do index.html ja bastam).
 */
const APERTO = ['sem-resumo', 'sem-seg', 'sem-data', 'sem-hora', 'sem-todas'];
function ajustaBarra() {
  const header = document.querySelector('header');
  header.classList.remove(...APERTO);
  if (!document.body.classList.contains('focus')) return;
  const tools = header.querySelector('.tools');
  const esquerda = ['back', 'clock', 'summary'].map((id) => document.getElementById(id));
  const cabe = () => {
    const limite = tools.getBoundingClientRect().left - 8; // 8 px de espaco antes dos icones
    return esquerda.every((e) => !e.getClientRects().length || e.getBoundingClientRect().right <= limite);
  };
  for (const c of APERTO) {
    if (cabe()) return;
    header.classList.add(c);
  }
}

/** Sai do zoom: se ele criou entrada no historico, volta nela (historico nao acumula). */
function leaveFocus() {
  if (!focusId) return;
  if (focusPushed && history.state && history.state.foco) { focusPushed = false; history.back(); }
  else setFocus('');
}

function toggleFocus(id) {
  if (focusId === id) leaveFocus(); else setFocus(id);
}

window.addEventListener('popstate', () => {
  focusPushed = false;
  const id = new URL(location.href).searchParams.get('cam');
  setFocus(id && tiles.has(id) ? id : '', true);
});

/**
 * O servidor (go2rtc) nao manda Cache-Control: um celular/TV com o painel aberto poderia
 * ficar dias com a versao antiga. A cada 5 min confere a versao publicada e recarrega se mudou.
 */
const APP_VERSION = document.querySelector('meta[name="app-version"]')?.content || '';
async function checkUpdate() {
  try {
    const html = await fetch('./', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''));
    const m = /<meta name="app-version" content="([^"]+)"/.exec(html);
    if (m && APP_VERSION && m[1] !== APP_VERSION) location.reload();
  } catch { /* servidor fora do ar: tenta na proxima */ }
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

/**
 * Aprimorar imagem (filtros de dia e de noite, ver index.html). Sempre comeca desligado ao abrir
 * o painel; o botao da estrela ciano (ou a tecla A) liga so ate a proxima abertura.
 * Ligado, cada camera recebe o filtro de dia ou de noite conforme a propria imagem:
 *   imagem preto e branco (infravermelho)          -> noite
 *   colorida de madrugada (21h-4h30, luz de poste) -> noite
 *   colorida no meio do dia (9h-16h)               -> dia
 *   colorida no amanhecer/entardecer: mais de 15% quase preta -> noite, senao dia
 * A imagem e conferida a cada 10 s e so troca depois de 3 leituras seguidas iguais (~30 s),
 * para nao ficar piscando no amanhecer/anoitecer.
 */
const ua = navigator.userAgent;
const webkitOnly = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  || (/Safari\//.test(ua) && !/Chrome|Chromium|Android|Firefox/.test(ua));
document.body.classList.toggle('so-cor', webkitOnly);

const LUZ = {
  intervaloMs: 10000, leiturasParaTrocar: 3, corMinima: 4.5, escuroMaxPct: 15,
  madrugada: [21, 4.5], // de 21h as 4h30: colorida = noite (luz de poste)
  meioDoDia: [9, 16],   // das 9h as 16h: colorida = dia
};
let probe = null;
let probeCtx = null;
function newProbe() {
  probe = document.createElement('canvas');
  probe.width = 192; probe.height = 108;
  probeCtx = probe.getContext('2d', { willReadFrequently: true });
}
newProbe();

/** 'dia' ou 'noite' pelo quadro atual da camera (null se ainda nao ha imagem). */
function lightOf(video) {
  if (!video || video.readyState < 2 || !video.videoWidth) return null;
  const W = probe.width, H = probe.height, B = 12;
  let d;
  try {
    probeCtx.drawImage(video, 0, 0, W, H);
    d = probeCtx.getImageData(0, 0, W, H).data;
  } catch (e) {
    // quadro "protegido" (raro, HLS em iPhone antigo) bloqueia a leitura do canvas para sempre:
    // troca o canvas para as outras cameras continuarem funcionando
    if (e && e.name === 'SecurityError') newProbe();
    return null;
  }
  let dark = 0, chroma = 0, blocks = 0;
  // cor media por bloco de 12x12: o "chuvisco" colorido de cada pixel se cancela, a cor real fica
  for (let by = 0; by < H; by += B) {
    for (let bx = 0; bx < W; bx += B) {
      let cb = 0, cr = 0;
      for (let y = by; y < by + B; y++) {
        for (let x = bx; x < bx + B; x++) {
          const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
          cb += -0.1687 * r - 0.3313 * g + 0.5 * b;
          cr += 0.5 * r - 0.4187 * g - 0.0813 * b;
          if (0.299 * r + 0.587 * g + 0.114 * b < 40) dark++;
        }
      }
      chroma += Math.hypot(cb, cr) / (B * B);
      blocks++;
    }
  }
  // preto e branco (infravermelho): sempre noite
  if (chroma / blocks < LUZ.corMinima) return 'noite';
  // colorida: a hora ajuda (de madrugada a imagem colorida e luz de poste; ao meio-dia, sol);
  // no amanhecer/entardecer decide a imagem (muita parte quase preta = noite)
  const now = new Date();
  const h = now.getHours() + now.getMinutes() / 60;
  if (h >= LUZ.madrugada[0] || h < LUZ.madrugada[1]) return 'noite';
  if (h >= LUZ.meioDoDia[0] && h < LUZ.meioDoDia[1]) return 'dia';
  return (100 * dark) / (W * H) > LUZ.escuroMaxPct ? 'noite' : 'dia';
}

/** Confere dia/noite de cada camera (so com o Aprimorar ligado e a tela visivel). */
function updateLight() {
  if (!document.body.classList.contains('aprimorar') || document.hidden) return;
  tiles.forEach((tile) => {
    if (!tile.isConnected) return; // fora da tela (modo uma camera): mantem a ultima leitura
    const now = lightOf(tile.querySelector('video'));
    if (!now) return;
    if (!tile.dataset.luz) { tile.dataset.luz = now; return; } // primeira leitura: aplica na hora
    if (now === tile.dataset.luz) { tile.luzSeguidas = 0; return; }
    tile.luzSeguidas = (tile.luzSeguidas || 0) + 1;
    if (tile.luzSeguidas >= LUZ.leiturasParaTrocar) { tile.dataset.luz = now; tile.luzSeguidas = 0; }
  });
}

function setEnhance(on) {
  document.body.classList.toggle('aprimorar', on);
  const btn = document.getElementById('enhance');
  btn.setAttribute('aria-pressed', String(on));
  btn.title = `Aprimorar imagem: ${on ? 'ligado (dia/noite automático em cada câmera)' : 'desligado'} (A)`;
  if (on) {
    // leitura nova ao ligar (a de horas atras pode estar errada): aplica ja na 1a leitura
    tiles.forEach((tile) => { delete tile.dataset.luz; tile.luzSeguidas = 0; });
    updateLight();
  }
}

/**
 * Modo claro/escuro (botao lua/sol). Escuro e o padrao; a escolha fica guardada neste aparelho
 * (o index.html ja aplica o modo guardado antes de desenhar a pagina, para nao piscar).
 */
function setTheme(tema, guardar) {
  const claro = tema === 'claro';
  if (claro) document.documentElement.dataset.tema = 'claro';
  else delete document.documentElement.dataset.tema;
  document.querySelector('meta[name="theme-color"]').content = claro ? '#ffffff' : '#0b0f15';
  const btn = document.getElementById('theme');
  btn.setAttribute('aria-pressed', String(claro));
  btn.title = claro ? 'Modo claro: clique para o modo escuro' : 'Modo escuro: clique para o modo claro';
  if (guardar) {
    try { localStorage.setItem('cameras-tema', claro ? 'claro' : 'escuro'); } catch { /* sem armazenamento */ }
  }
}

/**
 * Olho no topo: quantos aparelhos estao com o painel aberto e visivel agora (contando este).
 * O painel avisa o servidor a cada 15 s; a tela escondida (celular bloqueado, aba em segundo
 * plano, painel fechado) sai da conta na hora. O id do aparelho fica no navegador, entao duas
 * abas no mesmo aparelho contam 1. Servidor sem resposta (versao antiga): o olho some.
 */
const PRESENCA_MS = 15000;
function randomId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}
const tabId = randomId();
const deviceId = (() => {
  try {
    let id = localStorage.getItem('cameras-aparelho');
    if (!/^[0-9a-f]{16,40}$/.test(id || '')) { id = randomId(); localStorage.setItem('cameras-aparelho', id); }
    return id;
  } catch { return tabId; } // navegador sem armazenamento (modo privado restrito): conta por aba
})();

function showViewers(n) {
  const el = document.getElementById('viewers');
  const antes = el.hidden ? '' : el.querySelector('b').textContent;
  if (!Number.isInteger(n) || n < 1) { el.hidden = true; }
  else {
    el.hidden = false;
    el.querySelector('b').textContent = String(n);
    el.title = n === 1 ? 'Só este aparelho está vendo as câmeras agora'
      : `${n} aparelhos vendo as câmeras agora (contando este)`;
  }
  // o olho aparecer/sumir ou ganhar um algarismo muda o espaco da barra
  if ((el.hidden ? '' : String(n)).length !== antes.length) ajustaBarra();
}

let presencaBusy = false;
async function presenca(sair = false) {
  const url = `api/presenca?aparelho=${deviceId}&aba=${tabId}${sair ? '&sair=1' : ''}`;
  if (sair) {
    // keepalive: o aviso sai mesmo com a pagina fechando
    fetch(url, { cache: 'no-store', keepalive: true }).catch(() => {});
    return;
  }
  if (presencaBusy) return;
  presencaBusy = true;
  try {
    const r = await fetch(url, { cache: 'no-store' });
    showViewers(r.ok ? (await r.json()).aparelhos : null);
  } catch {
    showViewers(null);
  } finally {
    presencaBusy = false;
  }
}

function startPresenca() {
  if (!document.hidden) presenca(); // aberto em segundo plano: entra na conta ao aparecer
  setInterval(() => { if (!document.hidden) presenca(); }, PRESENCA_MS);
  document.addEventListener('visibilitychange', () => presenca(document.hidden));
  window.addEventListener('pagehide', () => presenca(true));
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) presenca(); });
}

async function main() {
  setEnhance(false);
  const cams = await fetch('cameras.json', { cache: 'no-store' }).then((r) => r.json());
  for (const cam of cams) tiles.set(cam.id, buildTile(cam));
  order = cams.map((c) => c.id);
  pinned = cams.filter((c) => Number(c.fixo) > 0)
    .sort((a, b) => Number(a.fixo) - Number(b.fixo)).map((c) => c.id);
  updateSummary();
  const initial = new URL(location.href).searchParams.get('cam');
  if (initial && tiles.has(initial)) focusId = initial;
  await loadStatus();
  setFocus(focusId);
  // recalcula ao mudar o tamanho (ResizeObserver + evento da janela como reforco)
  let pending = 0;
  const relayout = () => { if (!pending) pending = requestAnimationFrame(() => { pending = 0; layout(); ajustaBarra(); }); };
  if ('ResizeObserver' in window) new ResizeObserver(relayout).observe(mainEl);
  window.addEventListener('resize', () => { ajustaBarra(); relayout(); }); // barra na hora, sem esperar o quadro
  window.addEventListener('orientationchange', () => setTimeout(() => { layout(); ajustaBarra(); }, 300));
  document.addEventListener('fullscreenchange', relayout);
  setInterval(loadStatus, 60000);
  setInterval(checkUpdate, 5 * 60000);
  setInterval(updateLight, LUZ.intervaloMs);

  document.getElementById('back').addEventListener('click', leaveFocus);
  const fsBtn = document.getElementById('fullscreen');
  fsBtn.hidden = !document.fullscreenEnabled; // iPhone nao permite tela cheia de pagina
  fsBtn.addEventListener('click', toggleFullscreen);
  const toggleEnhance = () => setEnhance(!document.body.classList.contains('aprimorar'));
  document.getElementById('enhance').addEventListener('click', toggleEnhance);
  setTheme(document.documentElement.dataset.tema === 'claro' ? 'claro' : 'escuro', false);
  document.getElementById('theme').addEventListener('click', () => {
    setTheme(document.documentElement.dataset.tema === 'claro' ? 'escuro' : 'claro', true);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === 'Escape' && focusId && !document.fullscreenElement) leaveFocus();
    if (ev.key === 'f' || ev.key === 'F') toggleFullscreen();
    if (ev.key === 'a' || ev.key === 'A') toggleEnhance();
  });

  // App instalavel: o service worker so e aceito em https:// (endereco do Tailscale) ou localhost
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // data e hora em partes: em tela estreita o ano (e, bem estreita, os segundos) somem pelo CSS
  const clock = document.getElementById('clock');
  const part = (sel) => clock.querySelector(sel);
  const [cData, cAno, cHm, cSeg] = ['.data', '.ano', '.hm', '.seg'].map(part);
  const two = (n) => String(n).padStart(2, '0');
  const tick = () => {
    const d = new Date();
    cData.textContent = `${two(d.getDate())}/${two(d.getMonth() + 1)}`;
    cAno.textContent = `/${d.getFullYear()}`;
    cHm.textContent = `${two(d.getHours())}:${two(d.getMinutes())}`;
    cSeg.textContent = `:${two(d.getSeconds())}`;
  };
  tick();
  setInterval(tick, 1000);
  // a largura da data/hora (algarismos de largura fixa) so muda quando ela aparece e quando a
  // fonte termina de carregar
  ajustaBarra();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(ajustaBarra);

  startPresenca();
}

main().catch((e) => {
  // ex.: servico reiniciando bem na hora em que a tela abriu. Espera o servico responder
  // (a cada 5 s) e so entao recarrega: a tela nunca fica parada numa pagina de erro.
  grid.textContent = `Erro ao carregar as câmeras (${e.message}). Tentando de novo…`;
  const retry = async () => {
    try {
      const r = await fetch('cameras.json', { cache: 'no-store' });
      if (r.ok) { location.reload(); return; }
    } catch { /* ainda fora do ar */ }
    setTimeout(retry, 5000);
  };
  setTimeout(retry, 5000);
});
