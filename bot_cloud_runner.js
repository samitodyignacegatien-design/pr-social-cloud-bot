/**
 * bot_cloud_runner.js — Robot Cloud PR.SOCIAL (API Worker v1 + Cookies Instagram)
 * - Utilise l'API officielle PR.SOCIAL (https://api.pr.social/api/v1) : zéro cookie PR.SOCIAL, zéro scraping
 * - Normalise automatiquement IG_USERNAME (URL, @ ou pseudo brut) et affiche la liste exacte GET /accounts
 * - Passe l'examen initial (1 Like) pour débloquer les Follows + bouclier anti-rafale (pause 35 min)
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const API_BASE = 'https://api.pr.social/api/v1';
const API_TOKEN = (process.env.PR_SOCIAL_API_TOKEN || '').trim();
const RAW_IG_IDENTITY = (process.env.IG_USERNAME || '').trim();
const IG_USERNAME = RAW_IG_IDENTITY
  .replace(/^https?:\/\/(www\.)?instagram\.com\//i, '')
  .replace(/^@/, '')
  .split('/')[0]
  .split('?')[0]
  .trim()
  .toLowerCase();

const PROXY_URL = (process.env.PROXY_URL || process.env.WARP_PROXY || '').trim();
const MAX_RUNTIME_MINUTES = parseInt(process.env.MAX_RUNTIME_MINUTES || '310', 10);

const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'api_bot_state.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (_) {}
  return { completedTotal: 0, pausedUntil: 0 };
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (_) {}
}

// ============================================================================
// CLIENT API PR.SOCIAL
// ============================================================================
async function prApiGet(endpoint, params = {}) {
  const url = new URL(`${API_BASE}${endpoint}`);
  url.searchParams.set('api_token', API_TOKEN);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString(), { method: 'GET' });
  const rawText = await res.text();
  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('Retry-After') || '30', 10);
    return { error: 'flood', retry_after: retryAfter, http_status: 429 };
  }
  try {
    return JSON.parse(rawText);
  } catch (_) {
    return { error: 'invalid_json', http_status: res.status, raw: rawText.slice(0, 200) };
  }
}

async function prApiPost(endpoint, body = {}) {
  const url = new URL(`${API_BASE}${endpoint}`);
  url.searchParams.set('api_token', API_TOKEN);
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const rawText = await res.text();
  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('Retry-After') || '30', 10);
    return { error: 'flood', retry_after: retryAfter, http_status: 429 };
  }
  try {
    return JSON.parse(rawText);
  } catch (_) {
    return { error: 'invalid_json', http_status: res.status, raw: rawText.slice(0, 200) };
  }
}

// ============================================================================
// NORMALISATION COOKIES INSTAGRAM
// ============================================================================
function loadInstagramCookies() {
  const raw = (process.env.SESSION_COOKIES_JSON || '').trim();
  if (!raw) throw new Error('Secret SESSION_COOKIES_JSON manquant.');
  const cleaned = raw.replace(/\]\s*\[/g, ',');
  const parsed = JSON.parse(cleaned);

  return parsed
    .filter((c) => String(c.domain || '').includes('instagram.com'))
    .map((c) => {
      const cookie = {
        name: String(c.name || ''),
        value: String(c.value || ''),
        domain: c.domain,
        path: c.path || '/',
        httpOnly: Boolean(c.httpOnly),
        secure: true
      };
      const ss = String(c.sameSite || '').toLowerCase();
      if (ss === 'strict') cookie.sameSite = 'Strict';
      else if (ss === 'lax') cookie.sameSite = 'Lax';
      else cookie.sameSite = 'None';
      const exp = c.expires ?? c.expirationDate;
      if (typeof exp === 'number' && exp > 0) cookie.expires = Math.floor(exp);
      return cookie;
    });
}

// ============================================================================
// EXÉCUTION INSTAGRAM (FOLLOW OU LIKE D'EXAMEN)
// ============================================================================
async function executeInstagramAction(context, actionType, targetUrl) {
  const page = await context.newPage();
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('main button, main [role="button"], article', { timeout: 12000 }).catch(() => {});
    await sleep(rand(2200, 3500));

    await page.evaluate(() => {
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const dismiss = ['autoriser tous les cookies', 'allow all cookies', 'plus tard', 'not now', 'ignorer'];
      const b = Array.from(document.querySelectorAll('button')).find((el) => dismiss.includes(norm(el.innerText || '')));
      if (b) b.click();
    }).catch(() => {});
    await sleep(600);

    const checkSession = await page.evaluate(() => {
      const url = location.href;
      const loginForm = Boolean(document.querySelector('input[name="username"], input[name="password"]'));
      const txt = (document.body?.innerText || '').toLowerCase();
      const rateLimit = txt.includes('try again later') || txt.includes('réessayez plus tard') || txt.includes('action bloquée');
      return { url, loginForm, rateLimit };
    });

    if (checkSession.loginForm || checkSession.url.includes('/accounts/login') || checkSession.url.includes('/challenge')) {
      return { ok: false, reason: 'LOGGED_OUT' };
    }
    if (checkSession.rateLimit) {
      return { ok: false, reason: 'IG_RATE_LIMIT' };
    }

    // --- CAS 1 : LIKE (Examen de confirmation du compte IG) ---
    if (actionType === 'like') {
      const liked = await page.evaluate(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const heartSvg = Array.from(document.querySelectorAll('svg[aria-label="J’aime"], svg[aria-label="J\'aime"], svg[aria-label="Like"]'))
          .find((svg) => svg.getBoundingClientRect().width >= 20);
        if (!heartSvg) {
          const alreadyLiked = document.querySelector('svg[aria-label="Je n’aime plus"], svg[aria-label="Je n\'aime plus"], svg[aria-label="Unlike"]');
          return alreadyLiked ? 'ALREADY' : 'NOT_FOUND';
        }
        const btn = heartSvg.closest('button, [role="button"]');
        if (!btn) return 'NOT_FOUND';
        btn.click();
        await wait(2500);
        const confirmed = document.querySelector('svg[aria-label="Je n’aime plus"], svg[aria-label="Je n\'aime plus"], svg[aria-label="Unlike"]');
        return confirmed ? 'OK' : 'NOT_CONFIRMED';
      });

      if (liked === 'OK' || liked === 'ALREADY') return { ok: true };
      return { ok: false, reason: liked === 'NOT_FOUND' ? 'NO_FOLLOW_BTN' : 'CLICK_NOT_CONFIRMED' };
    }

    // --- CAS 2 : FOLLOW (Abonnement profil) ---
    const followResult = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’`]/g, "'").trim();
      const followLbls = ['suivre', 'follow', "s'abonner", 'sabonner', 'suivre en retour', 'follow back'];
      const followingLbls = ['suivi(e)', 'suivi', 'following', 'demande', 'demandé', 'requested', 'abonné', 'abonne(e)'];

      const scope = document.querySelector('main') || document.body;
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]'));

      const already = btns.find((b) => followingLbls.includes(norm(b.innerText || b.getAttribute('aria-label') || '')));
      if (already) return 'ALREADY';

      const target = btns.find((b) => followLbls.includes(norm(b.innerText || b.getAttribute('aria-label') || '')));
      if (!target) return 'NO_FOLLOW_BTN';

      target.click();
      await wait(3000);

      const updatedBtns = Array.from(scope.querySelectorAll('button, [role="button"]'));
      const confirmed = updatedBtns.some((b) => followingLbls.includes(norm(b.innerText || b.getAttribute('aria-label') || '')));
      return confirmed ? 'OK' : 'CLICK_NOT_CONFIRMED';
    });

    if (followResult === 'OK' || followResult === 'ALREADY') return { ok: true };
    return { ok: false, reason: followResult };
  } catch (err) {
    console.log(`⚠️ Erreur navigation IG (${targetUrl}) : ${err.message}`);
    return { ok: false, reason: 'NO_FOLLOW_BTN' };
  } finally {
    await page.close().catch(() => {});
  }
}

// ============================================================================
// BOUCLE PRINCIPALE API WORKER
// ============================================================================
async function main() {
  if (!API_TOKEN.startsWith('prsa_')) {
    throw new Error('❌ PR_SOCIAL_API_TOKEN invalide ou manquant (doit commencer par prsa_).');
  }
  if (!IG_USERNAME || !/^[a-z0-9._]{1,30}$/.test(IG_USERNAME)) {
    throw new Error(`❌ Secret IG_USERNAME invalide après normalisation (${IG_USERNAME.length} caractères).`);
  }

  console.log('================================================================');
  console.log('🚀 Bot Cloud PR.SOCIAL — Mode API Officielle v1 (Zéro scraping)');
  console.log(`🎯 Identité IG normalisée : ${IG_USERNAME} (longueur: ${IG_USERNAME.length})`);
  console.log('================================================================');

  const startTime = Date.now();
  const state = loadState();

  if (state.pausedUntil && state.pausedUntil > Date.now()) {
    const waitMs = state.pausedUntil - Date.now();
    console.log(`⏳ Pause de protection en cours (${Math.ceil(waitMs / 60000)} min restantes)...`);
    await sleep(waitMs);
    state.pausedUntil = 0;
    saveState(state);
  }

  // 1. Vérifier la santé de l'API
  const health = await prApiGet('/health');
  console.log('🩺 Statut API PR.SOCIAL :', JSON.stringify(health));

  // 2. Afficher la liste exacte des comptes liés via GET /accounts
  const listRes = await prApiGet('/accounts', { platform: 'instagram' });
  console.log('📂 Liste exacte GET /accounts :', JSON.stringify(listRes));

  let activeIdentity = IG_USERNAME;
  let alreadyLinked = false;

  if (Array.isArray(listRes.accounts)) {
    const matchedAcc = listRes.accounts.find((acc) => {
      const u = typeof acc === 'string' ? acc : (acc.username || acc.identity || acc.account || '');
      return u.toLowerCase().includes(IG_USERNAME);
    });
    if (matchedAcc) {
      alreadyLinked = true;
      activeIdentity = typeof matchedAcc === 'string'
        ? matchedAcc
        : (matchedAcc.username || matchedAcc.identity || matchedAcc.account || IG_USERNAME);
    }
  }

  if (alreadyLinked) {
    console.log(`✅ Compte Instagram trouvé dans GET /accounts : ${activeIdentity}`);
  } else {
    let linkRes = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      linkRes = await prApiPost('/accounts/add', {
        platform: 'instagram',
        usernames: [IG_USERNAME]
      });
      console.log(`🔗 Liaison compte IG (essai ${attempt}/3) :`, JSON.stringify(linkRes));

      if (!linkRes.error || linkRes.error !== 'server_error') break;
      await sleep(5000);
    }

    if (linkRes.error) {
      throw new Error(`❌ Échec liaison /accounts/add : ${JSON.stringify(linkRes)}`);
    }
    if (linkRes.on_site && linkRes.on_site.length > 0) {
      throw new Error(`❌ Compte encore lié sur le site web PR.SOCIAL (on_site). Délie-le du site.`);
    }
    if (linkRes.taken && linkRes.taken.length > 0) {
      throw new Error(`❌ Compte déjà lié à une autre clé API (taken).`);
    }
    if (linkRes.invalid && linkRes.invalid.length > 0) {
      throw new Error(`❌ Identité Instagram rejetée comme invalide par PR.SOCIAL (invalid).`);
    }
  }

  // 3. Récupérer les services disponibles (Instagram Follow & Like)
  const servicesRes = await prApiGet('/services');
  if (servicesRes.error) {
    throw new Error(`❌ Erreur /services : ${JSON.stringify(servicesRes)}`);
  }

  const services = servicesRes.services || [];
  const igFollowServices = services.filter((s) =>
    String(s.platform || '').toLowerCase() === 'instagram' &&
    String(s.type || s.name || '').toLowerCase().includes('follow')
  );
  const igLikeServices = services.filter((s) =>
    String(s.platform || '').toLowerCase() === 'instagram' &&
    String(s.type || s.name || '').toLowerCase().includes('like')
  );

  console.log(`📋 Services IG trouvés : ${igFollowServices.length} Follow(s), ${igLikeServices.length} Like(s)`);

  // 4. Démarrer Playwright uniquement pour Instagram
  const igCookies = loadInstagramCookies();
  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled']
  };
  if (PROXY_URL && PROXY_URL !== 'none') {
    launchOptions.proxy = { server: PROXY_URL };
    console.log(`🌐 Proxy actif : ${PROXY_URL}`);
  }

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1358, height: 820 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    locale: 'fr-FR'
  });
  await context.addCookies(igCookies);

  let sessionTasksDone = 0;
  let consecutiveClickFails = 0;
  let idParamKey = 'username';

  while ((Date.now() - startTime) / 60000 < MAX_RUNTIME_MINUTES) {
    try {
      // Vérifier si le compte IG doit passer l'examen de confirmation (1 Like)
      const confirmStatus = await prApiGet('/accounts/confirm', {
        platform: 'instagram',
        [idParamKey]: activeIdentity
      });

      let targetService = null;
      let actionMode = 'follow';

      if (confirmStatus.state && confirmStatus.state !== 'confirmed') {
        console.log(`🎓 État confirmation compte IG : ${confirmStatus.state}`);
        if (confirmStatus.state === 'checking') {
          await sleep((confirmStatus.retry_after || 60) * 1000);
          continue;
        }
        if (confirmStatus.state === 'waiting' && confirmStatus.post_url) {
          console.log(`❤️ Exécution du Like d'examen sur : ${confirmStatus.post_url}`);
          const examRes = await executeInstagramAction(context, 'like', confirmStatus.post_url);
          if (examRes.reason === 'LOGGED_OUT') break;
          await sleep(65000);
          continue;
        }
        actionMode = 'like';
        targetService = igLikeServices.find((s) => (s.available || 0) > 0) || igLikeServices[0];
        if (!targetService) {
          await prApiGet('/accounts/confirm', { platform: 'instagram', [idParamKey]: activeIdentity, post: 1 });
          await sleep(5000);
          continue;
        }
      } else {
        actionMode = 'follow';
        targetService = igFollowServices.find((s) => (s.available || 0) > 0) || igFollowServices[0];
      }

      if (!targetService) {
        console.log('💤 Aucun service Instagram disponible. Attente 60s...');
        await sleep(60000);
        continue;
      }

      // Prendre une commande via GET /getOrder
      let orderRes = await prApiGet('/getOrder', {
        service_id: targetService.service_id || targetService.id,
        [idParamKey]: activeIdentity
      });

      // Bascule automatique vers le paramètre "account" si "username" renvoie account_identity_invalid
      if (orderRes.error === 'account_identity_invalid' && idParamKey === 'username') {
        console.log('🔄 Bascule automatique du paramètre API vers "account"...');
        idParamKey = 'account';
        orderRes = await prApiGet('/getOrder', {
          service_id: targetService.service_id || targetService.id,
          [idParamKey]: activeIdentity
        });
      }

      if (orderRes.error) {
        const waitSec = orderRes.retry_after || 60;
        if (orderRes.error === 'empty') {
          console.log(`💤 Aucune commande disponible sur ce service. Pause ${waitSec}s...`);
        } else if (orderRes.error === 'account_limit' || orderRes.error === 'account_paused') {
          console.log(`⏳ Limite de rythme IG (${orderRes.limit || orderRes.error}). Attente ${waitSec}s...`);
        } else {
          console.log(`⚠️ Réponse API /getOrder : ${JSON.stringify(orderRes)} -> attente ${waitSec}s`);
        }
        await sleep(waitSec * 1000);
        continue;
      }

      const order = orderRes.order || orderRes;
      const orderId = order.order_id || order.id;
      const targetUrl = order.url || order.link;

      if (!orderId || !targetUrl) {
        console.log('⚠️ Commande reçue sans URL :', JSON.stringify(orderRes));
        await sleep(10000);
        continue;
      }

      console.log(`▶️ Commande #${orderId} [${actionMode.toUpperCase()}] -> ${targetUrl}`);
      const execRes = await executeInstagramAction(context, actionMode, targetUrl);

      if (execRes.reason === 'LOGGED_OUT') {
        console.error('🛑 Session Instagram déconnectée ! Mets à jour SESSION_COOKIES_JSON.');
        await prApiGet('/cancel', { order_id: orderId, [idParamKey]: activeIdentity }).catch(() => {});
        break;
      }

      if (execRes.ok) {
        const checkRes = await prApiGet('/check', { order_id: orderId, [idParamKey]: activeIdentity });
        sessionTasksDone++;
        consecutiveClickFails = 0;
        state.completedTotal = (state.completedTotal || 0) + 1;
        saveState(state);

        console.log(`✅ Commande #${orderId} rapportée ! Statut : ${checkRes.status || 'OK'} (Total: ${state.completedTotal})`);

        if (sessionTasksDone % 15 === 0) {
          console.log('☕ Pause respiratoire de 3 minutes après 15 tâches...');
          await sleep(3 * 60 * 1000);
        } else {
          const delaySec = Math.max(15, targetService.delay || 16);
          await sleep(rand(delaySec * 1000, (delaySec + 6) * 1000));
        }
      } else {
        console.log(`🔄 Échec sur #${orderId} (${execRes.reason}) -> libération via /ignore`);
        await prApiGet('/ignore', { order_id: orderId, [idParamKey]: activeIdentity }).catch(() => {});

        if (execRes.reason === 'CLICK_NOT_CONFIRMED' || execRes.reason === 'IG_RATE_LIMIT') {
          consecutiveClickFails++;
          if (execRes.reason === 'IG_RATE_LIMIT' || consecutiveClickFails >= 2) {
            console.log('🛡️ BOUCLIER ANTI-BAN : Pause de protection de 35 minutes...');
            consecutiveClickFails = 0;
            state.pausedUntil = Date.now() + 35 * 60 * 1000;
            saveState(state);
            await sleep(35 * 60 * 1000);
            state.pausedUntil = 0;
            saveState(state);
          }
        } else {
          consecutiveClickFails = 0;
          await sleep(4000);
        }
      }
    } catch (err) {
      console.error('⚠️ Erreur boucle API :', err.message);
      await sleep(15000);
    }
  }

  console.log('🏁 Fin du relais GitHub Actions. Sauvegarde de l’état...');
  saveState(state);
  await browser.close().catch(() => {});
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
