/**
 * API automática IBAL (Playwright = navegador real → evita Imunify360)
 *
 * Arranque:
 *   npm install
 *   npm start
 *
 * Luego: http://localhost:3000
 * API:   GET /api/consulta?matricula=129977
 */

const path = require('path');
const express = require('express');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const IBAL_URL = 'https://ibal.gov.co/pagos/';

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/** @type {import('playwright').Browser | null} */
let browser = null;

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

function parseFactura(html, matricula) {
  if (/no se encue?tran facturas pendientes/i.test(html)) {
    return {
      ok: true,
      pendiente: false,
      matricula,
      mensaje: 'No hay facturas pendientes',
    };
  }

  const amount = (html.match(/amount:\s*"(\d+)"/) || [])[1];
  const invoice =
    (html.match(/invoice:\s*"([^"]+)"/) || [])[1] ||
    (html.match(/N[úu]mero de factura\s+(\d+)/i) || [])[1];
  const name = (html.match(/name:\s*"([^"]+)"/) || [])[1] || matricula;
  const description = (html.match(/description:\s*"([^"]+)"/) || [])[1] || '';

  if (!amount || !invoice) {
    if (/Consulta Exitosa/i.test(html)) {
      throw new Error('El portal respondió OK pero no se pudo leer el valor');
    }
    throw new Error('Respuesta inesperada del portal IBAL');
  }

  const valor = Number(amount);
  return {
    ok: true,
    pendiente: true,
    matricula: name,
    numero_factura: invoice,
    valor,
    valor_formato: '$' + valor.toLocaleString('es-CO'),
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

    // Challenge "Un momento…" si aparece
    try {
      await page.waitForSelector('input[name="csrf_test_name"], input[name="matricula_cliente"]', {
        timeout: 25000,
      });
    } catch {
      await page.waitForTimeout(3000);
    }

    const csrf = await page.locator('input[name="csrf_test_name"]').first().inputValue().catch(() => '');
    if (!csrf) {
      throw new Error('No se encontró csrf_test_name (¿challenge anti-bot?)');
    }

    // Preferir rellenar el formulario visible y enviar
    const input = page.locator('input[name="matricula_cliente"]').first();
    await input.fill(String(matricula));

    const html = await page.evaluate(async ({ matricula, csrf }) => {
      const body = new URLSearchParams({
        csrf_test_name: csrf,
        matricula_cliente: matricula,
      });
      const res = await fetch('/pagos/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body,
        credentials: 'include',
      });
      return await res.text();
    }, { matricula: String(matricula), csrf });

    return parseFactura(html, String(matricula));
  } finally {
    await context.close();
  }
}

app.get('/api/consulta', async (req, res) => {
  const matricula = String(req.query.matricula || req.query.m || '').replace(/\D+/g, '');
  if (!matricula) {
    return res.status(400).json({ ok: false, error: 'Indica la matrícula' });
  }

  try {
    const data = await consultarMatricula(matricula);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(503).json({
      ok: false,
      error: err.message || 'No se pudo consultar IBAL',
    });
  }
});

app.post('/api/consulta', async (req, res) => {
  const matricula = String(req.body?.matricula || '').replace(/\D+/g, '');
  if (!matricula) {
    return res.status(400).json({ ok: false, error: 'Indica la matrícula' });
  }

  try {
    const data = await consultarMatricula(matricula);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(503).json({
      ok: false,
      error: err.message || 'No se pudo consultar IBAL',
    });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`IBAL consulta en http://localhost:${PORT}`);
});

process.on('SIGINT', async () => {
  if (browser) await browser.close();
  process.exit(0);
});
