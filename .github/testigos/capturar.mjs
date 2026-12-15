// Testigos de campañas de Ad Manager: abre la vista previa de cada línea en el sitio del país,
// busca el espacio donde salió la pieza, saca la captura (desktop y mobile) y anota qué otros
// anunciantes salieron en la misma página. Le devuelve todo a n8n («GAM · Testigos»).
// El repo es público: el log no muestra nombres de clientes ni URLs de vista previa, solo conteos.
import { chromium, devices } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const URL_N8N = process.env.N8N_TESTIGOS || 'https://forbesmexico.app.n8n.cloud/webhook/techhub-testigos';
const CLAVE = process.env.TESTIGOS_CLAVE || '';
const LOCAL = process.env.TESTIGOS_LOCAL || ''; // archivo de trabajos para probar sin n8n
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const DEBUG = !!process.env.TESTIGOS_DEBUG; // solo local: en Actions no se loguean URLs
const MOTIVOS = {}; // conteo de descartes, sin datos de clientes (el repo es público)
const motivo = (m) => { MOTIVOS[m] = (MOTIVOS[m] || 0) + 1; };
const log = (...a) => { if (DEBUG) console.log(new Date().toISOString().slice(11, 19), ...a); };
let browser;
const abrir = async () => { if (!browser || !browser.isConnected()) browser = await chromium.launch(process.env.CHROME_CANAL ? { channel: process.env.CHROME_CANAL } : {}); return browser; };

async function n8n(cuerpo) {
  const r = await fetch(URL_N8N, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-testigos-clave': CLAVE }, body: JSON.stringify(cuerpo) });
  if (!r.ok) throw new Error('n8n respondió ' + r.status);
  return r.json();
}

const DISPOSITIVOS = [
  { id: 'desktop', ctx: { viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1 } },
  { id: 'mobile', ctx: { ...devices['iPhone 13'], deviceScaleFactor: 2 } },
];

async function notas(sitio) {
  const browser = await abrir();
  // Las 3 primeras notas de la home: los bloques de nota (box, top) casi nunca están en la home
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const p = await ctx.newPage();
  let links = [];
  try {
    await p.goto(sitio, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await esperar(2500);
    const host = new URL(sitio).hostname.replace(/^www\./, '');
    links = await p.$$eval('a[href]', (as, host) => [...new Set(as.map((a) => a.href.split('#')[0].split('?')[0]))]
      .filter((h) => { try { const u = new URL(h); const s = u.pathname.split('/').filter(Boolean); return u.hostname.replace(/^www\./, '') === host && s.length >= 1 && s[s.length - 1].split('-').length >= 5 && !/(categoria|category|tag|autor|author|page)\//.test(u.pathname); } catch (e) { return false; } }), host);
  } catch (e) { /* sin notas: se usa solo la home */ }
  await ctx.close();
  return links.slice(0, 3);
}

async function slots(p) {
  return p.evaluate(() => {
    const g = window.googletag;
    if (!g || !g.pubads) return [];
    return g.pubads().getSlots().map((s) => {
      const i = s.getResponseInformation() || {};
      const el = document.getElementById(s.getSlotElementId());
      const r = el ? el.getBoundingClientRect() : { width: 0, height: 0, top: 0 };
      return { div: s.getSlotElementId(), adUnit: s.getAdUnitPath(), advertiserId: String(i.advertiserId || ''), lineItemId: String(i.lineItemId || ''), creativeId: String(i.creativeId || ''), saCreativeId: String(i.sourceAgnosticCreativeId || ''), w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top + window.scrollY) };
    });
  });
}

async function recorrer(p) {
  // Baja de a poco para que carguen los espacios con carga diferida
  const alto = await p.evaluate(() => document.body.scrollHeight);
  for (let y = 0; y < Math.min(alto, 14000); y += 700) { await p.evaluate((y) => window.scrollTo(0, y), y); await esperar(350); }
  await esperar(2500);
}

// La vista previa de Ad Manager fuerza la LÍNEA, pero cada espacio elige la creatividad que entra por tamaño:
// no se puede pedir una pieza puntual. Por eso, por línea y dispositivo, se recorren las páginas y se fotografía
// cada pieza de la línea que de verdad aparece (con su ID y su tamaño reales). Las que no aparecen quedan como faltantes.
// Antes de la foto: saca difuminados y carteles tipo «View ad to continue» (muro de anuncios que el sitio muestra a visitas de afuera)
async function limpiar(p) {
  await p.evaluate(() => {
    const todos = [];
    const juntar = (raiz) => raiz.querySelectorAll('*').forEach((e) => { todos.push(e); if (e.shadowRoot) juntar(e.shadowRoot); });
    juntar(document);
    const MURO = /view ad to continue|ver (un )?anuncio para continuar|watch an ad|continue reading/i;
    for (const e of todos) {
      const st = getComputedStyle(e);
      if (/blur/.test(st.filter)) e.style.setProperty('filter', 'none', 'important');
      if (/blur/.test(st.backdropFilter || '') || /blur/.test(st.webkitBackdropFilter || '')) e.style.setProperty('display', 'none', 'important');
      if ((e.tagName === 'BUTTON' || e.tagName === 'A' || e.getAttribute('role') === 'button') && MURO.test(e.textContent || '') && (e.textContent || '').length < 80) e.style.setProperty('display', 'none', 'important');
      if (e.tagName !== 'BODY' && e.tagName !== 'HTML' && (st.position === 'fixed' || st.position === 'absolute' || st.position === 'sticky') && MURO.test(e.textContent || '') && (e.textContent || '').length < 400) e.style.setProperty('display', 'none', 'important');
    }
  }).catch(() => {});
  await esperar(300);
}

async function capturarLineaDispositivo(paginas, piezas, d) {
  const out = [], hechas = new Set();
  const lineItemId = String(piezas[0].lineItemId);
  const INTENTOS = 12; // la línea forzada no sale en todas las cargas: se reintenta rotando la home y las notas
  for (let k = 0; k < INTENTOS; k++) {
    const pag = paginas[k % paginas.length];
    if (hechas.size >= piezas.length) break;
    const pedida = piezas.find((x) => !hechas.has(String(x.creativeId))) || piezas[0];
    let ctx;
    try {
      ctx = await (await abrir()).newContext(d.ctx);
      const p = await ctx.newPage();
      await p.route(/fundingchoicesmessages\.google\.com|fundingchoices/, (r) => r.abort()).catch(() => {});
      await p.goto(pag + new URL(pedida.preview).search, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await p.waitForFunction(() => window.googletag && window.googletag.pubadsReady, null, { timeout: 30000 }).catch(() => {});
      await esperar(5000);
      await recorrer(p);
      // Congela la rotación de avisos y saca capas que tapan (Offerwall, bloqueo del scroll)
      await p.evaluate(() => { try { window.googletag.pubads().refresh = () => {}; } catch (e) {} });
      await p.addStyleTag({ content: '.fc-ab-root,.fc-message-root,.fc-dialog-overlay,.fc-monetization-dialog-container,.fc-consent-root{display:none!important}html,body{overflow:auto!important}' }).catch(() => {});
      const ss = await slots(p);
      const nuestros = ss.filter((x) => x.lineItemId === lineItemId && x.creativeId && x.w > 0 && x.h > 0);
      if (!nuestros.length) motivo('la línea no salió');
      for (const mio of nuestros) {
        if (hechas.has(mio.creativeId)) continue;
        await p.evaluate((id) => document.getElementById(id).scrollIntoView({ block: 'center' }), mio.div);
        await esperar(4500);
        const real = await p.evaluate((id) => {
          const el = document.getElementById(id); if (!el) return null;
          const f = el.querySelector('iframe'); const r = (f || el).getBoundingClientRect();
          const s = window.googletag.pubads().getSlots().find((x) => x.getSlotElementId() === id);
          const i = (s && s.getResponseInformation()) || {};
          const vh = window.innerHeight, vw = window.innerWidth;
          const arriba = document.elementFromPoint(Math.min(vw - 1, Math.max(0, r.left + r.width / 2)), Math.min(vh - 1, Math.max(0, r.top + r.height / 2)));
          const visible = r.width > 0 && r.top >= -5 && r.bottom <= vh + 5 && !!arriba && (el.contains(arriba) || arriba === f);
          let borroso = false; for (let x = el; x && x !== document.body; x = x.parentElement) { const st = getComputedStyle(x); if (/blur/.test(st.filter) || Number(st.opacity) < 0.5) borroso = true; }
          return { w: Math.round(Number(f && f.getAttribute('width')) || r.width), h: Math.round(Number(f && f.getAttribute('height')) || r.height), creativeId: String(i.creativeId || ''), lineItemId: String(i.lineItemId || ''), visible, borroso };
        }, mio.div).catch(() => null);
        if (!real || real.lineItemId !== lineItemId || real.creativeId !== mio.creativeId) { motivo('cambió la pieza'); continue; }
        if (!real.visible) { motivo('tapada o fuera de pantalla'); continue; }
        if (real.borroso) { motivo('borrosa'); continue; }
        await limpiar(p);
        const vy = await p.evaluate(() => window.scrollY), vh = await p.evaluate(() => window.innerHeight);
        const img = await p.screenshot({ type: 'jpeg', quality: 80 });
        const vs = p.viewportSize(), dpr = d.ctx.deviceScaleFactor || 1;
        const otros = ss.filter((s) => s.div !== mio.div && s.advertiserId && s.advertiserId !== '0' && s.lineItemId !== lineItemId)
          .map((s) => ({ advertiserId: s.advertiserId, lineItemId: s.lineItemId, adUnit: s.adUnit, enPantalla: s.h > 0 && s.top < vy + vh && s.top + s.h > vy }));
        hechas.add(mio.creativeId);
        out.push({ lineItemId, creativeId: mio.creativeId, dispositivo: d.id, pagina: pag, adUnit: mio.adUnit, ancho: real.w, alto: real.h, imgW: vs.width * dpr, imgH: vs.height * dpr, img: img.toString('base64'), otros, encontrado: true });
      }
    } catch (e) { motivo('error de página'); log(d.id, 'falló', String(e.message || e).slice(0, 120)); }
    if (ctx) await ctx.close().catch(() => {});
  }
  return out;
}

async function capturarLinea(paginas, piezas) {
  const porDisp = await Promise.all(DISPOSITIVOS.map((d) => capturarLineaDispositivo(paginas, piezas, d)));
  const out = porDisp.flat();
  // Faltantes: creatividades pedidas que no aparecieron en ninguna pantalla
  for (const x of piezas) if (!out.some((c) => c.creativeId === String(x.creativeId))) out.push({ lineItemId: String(x.lineItemId), creativeId: String(x.creativeId), dispositivo: 'la creatividad ' + x.creativeId, encontrado: false });
  return out;
}

try {
  const { trabajos = [] } = LOCAL ? JSON.parse(readFileSync(LOCAL, 'utf8')) : await n8n(process.env.TESTIGOS_PEDIDO ? { accion: 'pendientes', prueba: { orderId: process.env.TESTIGOS_PEDIDO, solicitudId: process.env.TESTIGOS_SOLICITUD, edicion: process.env.TESTIGOS_EDICION || 'MX' } } : { accion: 'pendientes' });
  console.log('Campañas con testigos pendientes:', trabajos.length);
  for (const t of trabajos) {
    const paginas = [t.sitio, ...(await notas(t.sitio)).slice(0, 2)];
    const capturas = [];
    const porLinea = {};
    (t.lineas || []).forEach((l) => (porLinea[l.lineItemId] = porLinea[l.lineItemId] || []).push(l));
    for (const piezas of Object.values(porLinea)) capturas.push(...(await capturarLinea(paginas, piezas)));
    console.log('Piezas con captura:', new Set(capturas.filter((c) => c.encontrado).map((c) => c.creativeId)).size, 'de', (t.lineas || []).length, '· capturas:', capturas.filter((c) => c.encontrado).length, '· descartes:', JSON.stringify(MOTIVOS));
    if (LOCAL && !process.env.TESTIGOS_ENVIAR) {
      mkdirSync('salida', { recursive: true });
      capturas.forEach((c, i) => { if (c.img) writeFileSync(`salida/${i}-${c.dispositivo}.jpg`, Buffer.from(c.img, 'base64')); });
      writeFileSync('salida/resultado.json', JSON.stringify(capturas.map(({ img, ...x }) => x), null, 1));
    } else {
      const r = await n8n({ accion: 'resultado', solicitudId: t.solicitudId, lineas: (t.lineas || []).map(({ preview, ...x }) => x), capturas });
      console.log('n8n:', r && r.ok ? 'ok' : 'error');
    }
  }
} finally {
  if (browser) await browser.close().catch(() => {});
}
