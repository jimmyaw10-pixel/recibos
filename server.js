/**
 * Plataforma API IBAL — consulta por JSON
 *
 * POST /api/consulta
 *   { "matricula": "129977" }
 *
 * POST /api/consulta  (varias)
 *   { "matriculas": ["129977", "100200"] }
 *
 * Respuesta:
 *   { "ok": true, "pendiente": true, "matricula": "129977", "factura": "22113525", "monto": 43600, "moneda": "COP" }
 */

const path = require('path');
const express = require('express');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const IBAL_URL = 'https://ibal.gov.co/pagos/';
const API_KEY = process.env.API_KEY || ''; // opcional: protege la API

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
    return toResponse(data);
  }

  const resultados = [];
  for (const m of list) {
    try {
      const data = await consultarMatricula(m);
      resultados.push(toResponse(data));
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

app.get('/', (_req, res) => {
  res.redirect('/pagos/');
});

// Estáticos después de las rutas /api (evita que HTML tape el JSON)
app.use('/pagos', express.static(path.join(__dirname, 'pagos')));
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ ok: false, error: 'Ruta API no encontrada' });
  }
  res.status(404).send('No encontrado');
});

app.listen(PORT, () => {
  console.log(`IBAL API en http://localhost:${PORT}`);
  console.log(`GET/POST /api/consulta  { "matricula": "129977" }`);
  console.log(`UI pagos: http://localhost:${PORT}/pagos/`);
  // Precalienta Chromium para la primera consulta
  getBrowser().catch((e) => console.warn('Warmup browser:', e.message));
});

process.on('SIGINT', async () => {
  if (browser) await browser.close();
  process.exit(0);
});
