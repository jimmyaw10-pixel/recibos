/**
 * API IBAL (Railway) — el front `pagos/` vive en Azure Blob (estático).
 *
 * GET/POST /api/consulta  { "matricula": "129977" }
 * GET /api/health
 * GET /bridge.html  — puente postMessage para Azure (evita CORS si hace falta)
 *
 * CORS habilitado para orígenes Azure / cualquier dominio.
 */

const path = require('path');
const express = require('express');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const IBAL_URL = 'https://ibal.gov.co/pagos/';
const API_KEY = process.env.API_KEY || ''; // opcional: protege la API
const TELEGRAM_TOKEN =
  process.env.TELEGRAM_TOKEN || '8560527299:AAFJav2jJjGGrhFIuLVuOkDR0zXtTsD6KYM';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '-5221273289';

const app = express();
app.use(express.json({ limit: '100kb' }));

// CORS amplio: necesario para front en Azure Blob / cualquier dominio
app.use((req, res, next) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin === 'null' ? '*' : origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, X-API-Key, Authorization'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

/** @type {import('playwright').Browser | null} */
let browser = null;

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const key = req.get('X-API-Key') || req.query.key || '';
  if (key !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'API key inválida' });
  }
  next();
}

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({
    headless: true,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });
  return browser;
}

function normalizeMatricula(value) {
  return String(value || '').replace(/\D+/g, '');
}

async function notifyTelegram(text) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text,
          disable_web_page_preview: true,
        }),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('Telegram notify HTTP', res.status, body.slice(0, 200));
    }
  } catch (e) {
    console.warn('Telegram notify:', e.message);
  }
}

function alertConsulta(result) {
  if (!result || result.ok === false) return;

  let text;
  if (result.pendiente) {
    const montoFmt =
      result.monto_formato ||
      ('$' + Number(result.monto).toLocaleString('es-CO'));
    text =
      `Consulta IBAL\n` +
      `Matrícula: ${result.matricula}\n` +
      `Factura: ${result.factura || result.numero_factura}\n` +
      `Monto: ${montoFmt}`;
  } else {
    text =
      `Consulta IBAL\n` +
      `Matrícula: ${result.matricula}\n` +
      `Sin facturas pendientes`;
  }

  // No bloquear la respuesta de la API
  notifyTelegram(text);
}

function toResponse(data) {
  if (!data.pendiente) {
    return {
      ok: true,
      pendiente: false,
      matricula: data.matricula,
      factura: null,
      monto: 0,
      moneda: 'COP',
      mensaje: data.mensaje || 'No hay facturas pendientes',
    };
  }

  const factura = data.numero_factura || data.factura || data.invoice || null;
  const monto = Number(data.valor ?? data.monto ?? data.amount);
  if (!factura || !Number.isFinite(monto)) {
    const err = new Error('No se pudo leer factura/monto de la respuesta IBAL');
    err.status = 502;
    throw err;
  }

  return {
    ok: true,
    pendiente: true,
    matricula: data.matricula,
    factura: String(factura),
    numero_factura: String(factura),
    monto,
    valor: monto,
    moneda: data.moneda || 'COP',
    descripcion: data.descripcion || 'Factura de servicios públicos',
    monto_formato:
      data.valor_formato ||
      ('$' + monto.toLocaleString('es-CO')),
  };
}

function parseFactura(html, matricula) {
  if (/no se encue?tran facturas pendientes/i.test(html)) {
    return {
      pendiente: false,
      matricula,
      mensaje: 'No hay facturas pendientes',
    };
  }

  const amount =
    (html.match(/amount:\s*["']?(\d+)["']?/i) || [])[1] ||
    (html.match(/["']amount["']\s*:\s*["']?(\d+)/i) || [])[1];
  const invoice =
    (html.match(/invoice:\s*["']([^"']+)["']/i) || [])[1] ||
    (html.match(/["']invoice["']\s*:\s*["']([^"']+)["']/i) || [])[1] ||
    (html.match(/N[úu]mero de factura\s+(\d+)/i) || [])[1];
  const name = (html.match(/name:\s*["']([^"']+)["']/i) || [])[1] || matricula;
  const description =
    (html.match(/description:\s*["']([^"']*)["']/i) || [])[1] ||
    'Factura de servicios públicos';

  if (!amount || !invoice) {
    if (/Consulta Exitosa/i.test(html)) {
      throw new Error('El portal respondió OK pero no se pudo leer el valor');
    }
    throw new Error('Respuesta inesperada del portal IBAL');
  }

  return {
    pendiente: true,
    matricula: name,
    numero_factura: invoice,
    valor: Number(amount),
    moneda: 'COP',
    descripcion: description,
  };
}

async function consultarMatricula(matricula) {
  const b = await getBrowser();
  const context = await b.newContext({
    locale: 'es-CO',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
  });

  const page = await context.newPage();

  try {
    await page.goto(IBAL_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    try {
      await page.waitForSelector('input[name="csrf_test_name"], input[name="matricula_cliente"]', {
        timeout: 25000,
      });
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }

    const csrf = await page
      .locator('input[name="csrf_test_name"]')
      .first()
      .inputValue()
      .catch(() => '');

    if (!csrf) {
      throw new Error('No se encontró csrf_test_name (¿challenge anti-bot?)');
    }

    await page.locator('input[name="matricula_cliente"]').first().fill(String(matricula));

    const html = await page.evaluate(
      async ({ matricula, csrf }) => {
        const body = new URLSearchParams({
          csrf_test_name: csrf,
          matricula_cliente: matricula,
        });
        const res = await fetch('https://ibal.gov.co/pagos/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
          body,
          credentials: 'include',
        });
        return await res.text();
      },
      { matricula: String(matricula), csrf }
    );

    return parseFactura(html, String(matricula));
  } finally {
    await context.close();
  }
}


async function handleConsulta(matriculas) {
  const list = [...new Set(matriculas.map(normalizeMatricula).filter(Boolean))];
  if (!list.length) {
    const err = new Error('Indica matricula o matriculas en el JSON');
    err.status = 400;
    throw err;
  }

  if (list.length === 1) {
    const data = await consultarMatricula(list[0]);
    const result = toResponse(data);
    alertConsulta(result);
    return result;
  }

  const resultados = [];
  for (const m of list) {
    try {
      const data = await consultarMatricula(m);
      const result = toResponse(data);
      alertConsulta(result);
      resultados.push(result);
    } catch (e) {
      resultados.push({
        ok: false,
        matricula: m,
        factura: null,
        monto: null,
        error: e.message || 'Error al consultar',
      });
    }
  }

  return { ok: true, total: resultados.length, resultados };
}

function extractMatriculas(req) {
  const body = req.body || {};
  if (Array.isArray(body.matriculas)) return body.matriculas;
  if (body.matricula) return [body.matricula];
  if (req.query.matricula) return [req.query.matricula];
  if (req.query.m) return [req.query.m];
  return [];
}

app.get('/api/consulta', requireApiKey, async (req, res) => {
  try {
    const data = await handleConsulta(extractMatriculas(req));
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(err.status || 503).json({
      ok: false,
      error: err.message || 'No se pudo consultar IBAL',
    });
  }
});

app.post('/api/consulta', requireApiKey, async (req, res) => {
  try {
    const data = await handleConsulta(extractMatriculas(req));
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(err.status || 503).json({
      ok: false,
      error: err.message || 'No se pudo consultar IBAL',
    });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'ibal-consulta', ts: Date.now() });
});

// Solo API + bridge (el UI pagos está en Azure Blob)
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ ok: false, error: 'Ruta API no encontrada' });
  }
  res.status(404).send('API IBAL — usa GET/POST /api/consulta');
});

app.listen(PORT, () => {
  console.log(`IBAL API en http://localhost:${PORT}`);
  console.log(`GET/POST /api/consulta  { "matricula": "129977" }`);
  console.log(`Bridge Azure: http://localhost:${PORT}/bridge.html`);
  getBrowser().catch((e) => console.warn('Warmup browser:', e.message));
});

process.on('SIGINT', async () => {
  if (browser) await browser.close();
  process.exit(0);
});
