/**
 * Aadhaar Download Tool - Cloud Chrome Version
 * Uses Browserless.io instead of local Puppeteer
 * Zero Chromium/Puppeteer dependencies
 */

const express = require('express');
const { PDFDocument } = require('pdf-lib');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const sessions = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > 10 * 60 * 1000) {
      if (s.tmpFile && fs.existsSync(s.tmpFile)) fs.unlinkSync(s.tmpFile);
      sessions.delete(id);
    }
  }
}, 60000);

function callBrowserless(script) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ code: script });
    const options = {
      hostname: 'chrome.browserless.io',
      port: 443,
      path: '/execute?timeout=60000',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
      },
      timeout: 65000,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (!parsed.success) reject(new Error(parsed.error || 'Browserless error'));
          else resolve(parsed.data);
        } catch (e) {
          reject(new Error(`Parse error: ${e.message}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Browserless timeout')); });
    req.write(payload);
    req.end();
  });
}

function derivePassword(name, dob) {
  const letters = (name || '').replace(/[^a-zA-Z]/g, '').toUpperCase();
  const namePart = letters.substring(0, 4).padEnd(4, 'A');
  const yearMatch = (dob || '').match(/\b(\d{4})\b/);
  const year = yearMatch ? yearMatch[1] : new Date().getFullYear().toString();
  return `${namePart}${year}`;
}

async function unlockPdf(buffer, password) {
  try {
    const pdfDoc = await PDFDocument.load(buffer, { password, ignoreEncryption: false });
    const bytes = await pdfDoc.save({ useObjectStreams: false });
    return Buffer.from(bytes);
  } catch (err) {
    throw new Error(`PDF unlock failed: ${err.message}`);
  }
}

app.post('/api/initiate-aadhaar-download', async (req, res) => {
  const { uid, name, dob } = req.body;
  if (!uid || !name || !dob) return res.status(400).json({ error: 'uid, name, dob required' });

  const cleanUid = uid.replace(/\s/g, '');
  if (!/^\d{12}$/.test(cleanUid)) return res.status(400).json({ error: 'UID must be 12 digits' });

  const sessionId = uuidv4();
  console.log(`[${sessionId}] Initiating for UID: ${cleanUid.slice(0, 4)}XXXX`);

  try {
    const script = `
      (async () => {
        const page = await browser.newPage();
        await page.goto('https://myaadhaar.uidai.gov.in/genricDownloadAadhaar/en', { waitUntil: 'networkidle2', timeout: 60000 });
        const input = await page.$('input[formcontrolname="aadhaarNumber"]') || await page.$('input[placeholder*="Aadhaar"]') || await page.$('input[maxlength="12"]');
        if (!input) throw new Error('UID input not found');
        await input.type('${cleanUid}', { delay: 50 });
        await page.waitForTimeout(2000);
        let captchaBase64 = null;
        const img = await page.$('img[src*="captcha"]') || await page.$('img[alt*="captcha"]') || await page.$('img[alt*="Captcha"]');
        if (img) {
          captchaBase64 = await page.evaluate(el => {
            const canvas = document.createElement('canvas');
            canvas.width = el.width; canvas.height = el.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(el, 0, 0);
            return canvas.toDataURL('image/png');
          }, img);
        } else {
          captchaBase64 = await page.screenshot({ encoding: 'base64' });
        }
        await page.close();
        return captchaBase64;
      })()
    `;

    const captchaBase64 = await callBrowserless(script);
    sessions.set(sessionId, { name, dob, createdAt: Date.now(), state: 'captcha_pending', tmpFile: null });

    return res.json({ sessionId, captchaBase64, message: 'Enter CAPTCHA' });
  } catch (err) {
    console.error(`[${sessionId}] Error:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/submit-captcha', async (req, res) => {
  const { sessionId, captchaText } = req.body;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session expired' });
  if (session.state !== 'captcha_pending') return res.status(400).json({ error: 'Invalid state' });

  try {
    const script = `
      (async () => {
        const page = await browser.newPage();
        await page.goto('https://myaadhaar.uidai.gov.in/genricDownloadAadhaar/en', { waitUntil: 'networkidle2' });
        const input = await page.$('input[formcontrolname="captchaValue"]') || await page.$('input[placeholder*="captcha"]') || await page.$('input[id*="captcha"]');
        if (input) await input.type('${captchaText.trim()}', { delay: 50 });
        const btn = await page.$('button[type="submit"]') || await page.$('.send-otp-btn');
        if (btn) await btn.click();
        await page.waitForTimeout(2000);
        await page.close();
        return { ok: true };
      })()
    `;
    await callBrowserless(script);
    session.state = 'otp_pending';
    return res.json({ success: true, message: 'OTP sent' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/submit-otp', async (req, res) => {
  const { sessionId, otp } = req.body;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session expired' });

  const { name, dob } = session;
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aadhaar-'));

  try {
    const script = `
      (async () => {
        const page = await browser.newPage();
        const client = await page.target().createCDPSession();
        await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '${downloadDir}' });
        await page.goto('https://myaadhaar.uidai.gov.in/genricDownloadAadhaar/en', { waitUntil: 'networkidle2' });
        const input = await page.$('input[formcontrolname="otp"]') || await page.$('input[placeholder*="OTP"]') || await page.$('input[maxlength="6"]');
        if (input) await input.type('${otp.trim()}', { delay: 50 });
        const btn = await page.$('button[type="submit"]') || await page.$('.verify-otp-btn');
        if (btn) await btn.click();
        await page.waitForTimeout(5000);
        await page.close();
        return { ok: true };
      })()
    `;

    await callBrowserless(script);
    await new Promise(r => setTimeout(r, 3000));

    const files = fs.readdirSync(downloadDir).filter(f => f.endsWith('.pdf'));
    if (!files.length) throw new Error('PDF not downloaded');

    const pdfBuffer = fs.readFileSync(path.join(downloadDir, files[0]));
    const password = derivePassword(name, dob);

    let unlocked;
    try {
      unlocked = await unlockPdf(pdfBuffer, password);
    } catch (_) {
      unlocked = pdfBuffer;
    }

    try {
      fs.readdirSync(downloadDir).forEach(f => fs.unlinkSync(path.join(downloadDir, f)));
      fs.rmdirSync(downloadDir);
    } catch (_) {}

    sessions.delete(sessionId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="aadhaar.pdf"');
    return res.send(unlocked);
  } catch (err) {
    console.error('OTP error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/session-status/:id', (req, res) => {
  const session = sessions.get(req.params.id);
  return res.json({ exists: !!session, state: session?.state });
});

app.post('/api/cleanup', async (req, res) => {
  if (req.body.sessionId) sessions.delete(req.body.sessionId);
  return res.json({ ok: true });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n🚀 Aadhaar Download Tool on http://localhost:${PORT}`);
  console.log(`   Backend: Browserless.io (cloud Chrome)`);
  console.log(`   Status: READY\n`);
});

module.exports = app;
