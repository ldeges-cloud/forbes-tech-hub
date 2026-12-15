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

async function capturarLinea(sitio, paginas, linea) {
  const query = new URL(linea.preview).search; // ?google_preview=…&iu=…&gdfp_req=1&lineItemId=…&creativeId=…
  return Promise.all(DISPOSITIVOS.map(async (d) => {
    let hecho = null;
    for (const pag of paginas) {
      let ctx;
      try {
        ctx = await (await abrir()).newContext(d.ctx);
        const p = await ctx.newPage();
        await p.route(/fundingchoicesmessages\.google\.com|fundingchoices/, (r) => r.abort()).catch(() => {});
        log(d.id, 'abro', pag);
        await p.goto(pag + query, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await p.waitForFunction(() => window.googletag && window.googletag.pubadsReady, null, { timeout: 30000 }).catch(() => {});
        await esperar(5000);
        await recorrer(p);
        const ss = await slots(p);
        log(d.id, 'espacios', ss.length, ss.map((x) => x.lineItemId).join(','));
        // Primero la creatividad exacta (una línea puede tener varias piezas en distintos espacios); si no, cualquier espacio de la línea
        // Solo la creatividad exacta: si otra pieza de la misma línea ocupa el espacio, no sirve como testigo de esta
        const mio = ss.find((s) => s.creativeId === String(linea.creativeId) && s.w > 0 && s.h > 0);
        { const nuestros = ss.filter((x) => x.lineItemId === String(linea.lineItemId)); if (nuestros.length) { motivo('espacios de la línea'); if (nuestros.some((x) => x.creativeId === String(linea.creativeId))) motivo('coincide creativeId'); if (nuestros.some((x) => x.saCreativeId === String(linea.creativeId))) motivo('coincide sourceAgnostic'); if (nuestros.some((x) => !x.creativeId)) motivo('creativeId vacío'); } }
        if (!mio) motivo(ss.some((x) => x.lineItemId === String(linea.lineItemId)) ? 'salió otra pieza de la línea' : 'la línea no salió');
        if (mio) {
          // Congela la rotación de avisos del sitio (si no, el espacio puede cambiar de anunciante mientras esperamos)
          await p.evaluate(() => { try { const pa = window.googletag.pubads(); pa.refresh = () => {}; } catch (e) {} });
          // Saca capas que tapan: Offerwall/mensajes, difuminados y bloqueo del scroll
          await p.addStyleTag({ content: '.fc-ab-root,.fc-message-root,.fc-dialog-overlay,.fc-monetization-dialog-container,.fc-consent-root{display:none!important}html,body{overflow:auto!important}' }).catch(() => {});
          await p.evaluate((id) => document.getElementById(id).scrollIntoView({ block: 'center' }), mio.div);
          await esperar(6500);
          const vy = await p.evaluate(() => window.scrollY), vh = await p.evaluate(() => window.innerHeight);
          // Medida real de la pieza ya cargada (el iframe del aviso), no la del espacio reservado antes de que cargara
          const real = await p.evaluate((id) => {
            const el = document.getElementById(id); if (!el) return null;
            const f = el.querySelector('iframe'); const r = (f || el).getBoundingClientRect();
            const s = window.googletag.pubads().getSlots().find((x) => x.getSlotElementId() === id);
            const i = (s && s.getResponseInformation()) || {};
            const vh = window.innerHeight, vw = window.innerWidth;
            const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2)), cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
            const arriba = document.elementFromPoint(cx, cy);
            const visible = r.width > 0 && r.top >= -5 && r.bottom <= vh + 5 && !!arriba && (el.contains(arriba) || arriba === f);
            let borroso = false; for (let x = el; x && x !== document.body; x = x.parentElement) { const st = getComputedStyle(x); if (/blur/.test(st.filter) || Number(st.opacity) < 0.5) borroso = true; }
            return { w: Math.round(Number(f && f.getAttribute('width')) || r.width), h: Math.round(Number(f && f.getAttribute('height')) || r.height), creativeId: String(i.creativeId || ''), visible, borroso };
          }, mio.div).catch(() => null);
          // Solo vale si la pieza que se ve es la pedida, entera en pantalla, sin nada encima ni difuminada
          if (!real || real.creativeId !== String(linea.creativeId) || !real.visible || real.borroso) {
            motivo(!real ? 'sin datos' : real.creativeId !== String(linea.creativeId) ? 'cambió la pieza' : !real.visible ? 'tapada o fuera de pantalla' : 'borrosa');
            log(d.id, 'descarto', real ? [real.creativeId === String(linea.creativeId) ? 'misma pieza' : 'otra pieza', real.visible ? 'visible' : 'tapada', real.borroso ? 'borrosa' : ''].join(' ') : 'sin datos');
            throw new Error('pieza no visible');
          }
          mio.w = real.w; mio.h = real.h;
          const img = await p.screenshot({ type: 'jpeg', quality: 80 });
          const vs = p.viewportSize(), dpr = d.ctx.deviceScaleFactor || 1;
          const otros = ss.filter((s) => s.div !== mio.div && s.advertiserId && s.advertiserId !== '0' && s.lineItemId !== String(linea.lineItemId))
            .map((s) => ({ advertiserId: s.advertiserId, lineItemId: s.lineItemId, adUnit: s.adUnit, enPantalla: s.h > 0 && s.top < vy + vh && s.top + s.h > vy }));
          hecho = { lineItemId: String(linea.lineItemId), creativeId: String(linea.creativeId), dispositivo: d.id, pagina: pag, adUnit: mio.adUnit, ancho: mio.w, alto: mio.h, imgW: vs.width * dpr, imgH: vs.height * dpr, img: img.toString('base64'), otros, encontrado: true };
        }
      } catch (e) { log(d.id, 'falló', String(e.message || e).slice(0, 120)); }
      if (ctx) await ctx.close().catch(() => {});
      if (hecho) break;
    }
    return hecho || { lineItemId: String(linea.lineItemId), creativeId: String(linea.creativeId), dispositivo: d.id, encontrado: false };
  }));
}

try {
  const { trabajos = [] } = LOCAL ? JSON.parse(readFileSync(LOCAL, 'utf8')) : await n8n(process.env.TESTIGOS_PEDIDO ? { accion: 'pendientes', prueba: { orderId: process.env.TESTIGOS_PEDIDO, solicitudId: process.env.TESTIGOS_SOLICITUD, edicion: process.env.TESTIGOS_EDICION || 'MX' } } : { accion: 'pendientes' });
  console.log('Campañas con testigos pendientes:', trabajos.length);
  for (const t of trabajos) {
    const paginas = [t.sitio, ...(await notas(t.sitio)).slice(0, 2)];
    const capturas = [];
    const ls = t.lineas || [];
    for (let i = 0; i < ls.length; i += 2) (await Promise.all(ls.slice(i, i + 2).map((l) => capturarLinea(t.sitio, paginas, l)))).forEach((r) => capturas.push(...r));
    console.log('Capturas:', capturas.filter((c) => c.encontrado).length, 'de', capturas.length, '· descartes:', JSON.stringify(MOTIVOS));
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
