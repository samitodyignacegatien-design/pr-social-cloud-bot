const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// ============================================================================
// CONFIGURATION & SECRETS
// ============================================================================
const RAW_COOKIES = process.env.SESSION_COOKIES_JSON || '[]';
const PROXY_URL = process.env.WARP_PROXY || 'socks5://127.0.0.1:40000';
const STATE_DIR = path.join(process.cwd(), 'données');
const STATE_FILE = path.join(STATE_DIR, 'state.json');

const MAX_RUNTIME_MS = 5 * 60 * 60 * 1000 + 15 * 60 * 1000; // 5h15 max avant relais GitHub Actions
const PAUSE_EVERY_N_TASKS = 15;
const BREATHING_PAUSE_MS = 3 * 60 * 1000; // 3 minutes
const ANTI_BAN_PAUSE_MS = 35 * 60 * 1000; // 35 minutes

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelay(minMs, maxMs) {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (e) {
    console.log('⚠️ Impossible de lire state.json, initialisation par défaut.');
  }
  return {
    completedTotal: 0,
    consecutiveClickFails: 0,
    pausedUntil: 0,
    sessionValid: true
  };
}

function saveState(state) {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.log('⚠️ Erreur sauvegarde state.json :', e.message);
  }
}

function normalizeCookies(rawJsonStr) {
  let parsed = [];
  try {
    parsed = JSON.parse(rawJsonStr);
  } catch (e) {
    throw new Error('SESSION_COOKIES_JSON invalide (erreur de syntaxe JSON).');
  }

  return parsed.map((c) => {
    const cookie = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      httpOnly: Boolean(c.httpOnly),
      secure: c.secure !== false
    };

    const exp = c.expires || c.expirationDate;
    if (exp && Number(exp) > 0) {
      cookie.expires = Math.floor(Number(exp));
    }

    const ss = String(c.sameSite || '').toLowerCase();
    if (ss === 'strict') cookie.sameSite = 'Strict';
    else if (ss === 'lax') cookie.sameSite = 'Lax';
    else cookie.sameSite = 'None';

    return cookie;
  });
}

// ============================================================================
// VÉRIFICATION SESSION INSTAGRAM AU DÉMARRAGE
// ============================================================================
async function verifyInstagramSession(context) {
  const page = await context.newPage();
  try {
    await page.goto('https://www.instagram.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    });
    await page.waitForTimeout(3000);

    const cookies = await context.cookies('https://www.instagram.com');
    const hasSessionId = cookies.some((c) => c.name === 'sessionid' && c.value && c.value.length > 10);

    const isLoggedOut = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('button, a[role="button"], a'));
      return els.some((el) => {
        const txt = (el.innerText || '').trim().toLowerCase();
        return txt === 'se connecter' || txt === 'log in' || txt === 's’inscrire' || txt === "s'inscrire";
      });
    });

    if (!hasSessionId || isLoggedOut) {
      return false;
    }
    return true;
  } catch (err) {
    console.log('⚠️ Erreur vérification session IG :', err.message);
    return false;
  } finally {
    await page.close().catch(() => {});
  }
}

// ============================================================================
// EXÉCUTION D'UN ABONNEMENT INSTAGRAM (AVEC DIAGNOSTIC & ATTENTE SÉLECTEUR)
// ============================================================================
async function executeInstagramFollow(context, targetUsername) {
  const igPage = await context.newPage();
  try {
    await igPage.goto(`https://www.instagram.com/${targetUsername}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000
    });

    // Attente explicite du chargement des boutons du profil (utile sous proxy WARP)
    await igPage.waitForSelector('header section, main button', { timeout: 12000 }).catch(() => {});
    await igPage.waitForTimeout(2200);

    const pageDiag = await igPage.evaluate(() => {
      const url = window.location.href;
      const bodySnippet = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140);

      const allLinksAndBtns = Array.from(document.querySelectorAll('button, a[role="button"], a'));
      const loggedOut = allLinksAndBtns.some((el) => {
        const t = (el.innerText || '').trim().toLowerCase();
        return t === 'se connecter' || t === 'log in' || t === 's’inscrire' || t === "s'inscrire";
      });

      const mainEl = document.querySelector('main') || document.body;
      const mainBtns = Array.from(mainEl.querySelectorAll('button'));
      const shortBtns = mainBtns
        .map((b) => (b.innerText || '').trim())
        .filter((t) => t.length > 0 && t.length <= 25);

      const followIdx = mainBtns.findIndex((b) => {
        const t = (b.innerText || '').trim().toLowerCase();
        return ['suivre', 's’abonner', "s'abonner", 'follow', 'suivre en retour', 'follow back'].includes(t);
      });

      const alreadyIdx = mainBtns.findIndex((b) => {
        const t = (b.innerText || '').trim().toLowerCase();
        return ['suivi(e)', 'abonné(e)', 'following', 'demandé', 'requested'].includes(t);
      });

      return { url, bodySnippet, loggedOut, shortBtns, followIdx, alreadyIdx };
    });

    // Vérification perte de session / challenge
    if (pageDiag.loggedOut || pageDiag.url.includes('/accounts/login') || pageDiag.url.includes('/challenge/')) {
      console.log(`⚠️ Session Instagram coupée ou challenge sur @${targetUsername} | URL: ${pageDiag.url}`);
      return { success: false, reason: 'LOGGED_OUT' };
    }

    // Si déjà abonné
    if (pageDiag.alreadyIdx !== -1) {
      return { success: true, reason: 'ALREADY_FOLLOWING' };
    }

    // Si aucun bouton Suivre trouvé -> diagnostic détaillé sans déclencher l'anti-ban
    if (pageDiag.followIdx === -1) {
      console.log(
        `ℹ️ Détail Instagram (@${targetUsername}) : NO_FOLLOW_BTN | URL: ${pageDiag.url} | Texte: "${pageDiag.bodySnippet}" | Boutons: ${JSON.stringify(pageDiag.shortBtns)}`
      );
      return { success: false, reason: 'NO_FOLLOW_BTN' };
    }

    // Clic sur le bouton Suivre
    await igPage.evaluate((idx) => {
      const mainEl = document.querySelector('main') || document.body;
      const mainBtns = Array.from(mainEl.querySelectorAll('button'));
      if (mainBtns[idx]) mainBtns[idx].click();
    }, pageDiag.followIdx);

    await igPage.waitForTimeout(randomDelay(3000, 4500));

    // Vérification de confirmation du clic
    const confirmed = await igPage.evaluate(() => {
      const mainEl = document.querySelector('main') || document.body;
      const mainBtns = Array.from(mainEl.querySelectorAll('button'));
      return mainBtns.some((b) => {
        const t = (b.innerText || '').trim().toLowerCase();
        return ['suivi(e)', 'abonné(e)', 'following', 'demandé', 'requested'].includes(t);
      });
    });

    if (confirmed) {
      return { success: true, reason: 'FOLLOWED' };
    } else {
      return { success: false, reason: 'CLICK_NOT_CONFIRMED' };
    }
  } catch (err) {
    console.log(`⚠️ Exception navigation IG (@${targetUsername}) : ${err.message}`);
    return { success: false, reason: 'NO_FOLLOW_BTN' };
  } finally {
    await igPage.close().catch(() => {});
  }
}

// ============================================================================
// GESTION DES TÂCHES SUR PR.SOCIAL (MODE SANS CAPTURE)
// ============================================================================
async function getNextInstagramTask(prPage) {
  await prPage.goto('https://pr.social/tasks', {
    waitUntil: 'domcontentloaded',
    timeout: 30000
  });
  await prPage.waitForTimeout(3000);

  // Filtrer uniquement les tâches d'abonnement Instagram
  const taskInfo = await prPage.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.task-card, .card, tr, [data-task-id], div'));
    for (const el of cards) {
      const text = (el.innerText || '').toLowerCase();
      const igLink = el.querySelector('a[href*="instagram.com/"]');
      if (igLink && (text.includes('follow') || text.includes('suivre') || text.includes('abonner') || text.includes('instagram'))) {
        const href = igLink.getAttribute('href') || '';
        const match = href.match(/instagram\.com\/([a-zA-Z0-9._]+)/i);
        const username = match ? match[1] : null;
        if (username && !['p', 'reel', 'explore', 'stories'].includes(username.toLowerCase())) {
          const startBtn = el.querySelector('button, a.btn, [role="button"]');
          if (startBtn) startBtn.click();
          return {
            found: true,
            username,
            taskId: el.getAttribute('data-task-id') || Math.floor(Math.random() * 900 + 100)
          };
        }
      }
    }
    return { found: false };
  });

  return taskInfo;
}

async function confirmPrTaskWithoutScreenshot(prPage) {
  await prPage.waitForTimeout(1500);
  await prPage.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, a.btn'));
    const verifyBtn = btns.find((b) => {
      const t = (b.innerText || '').trim().toLowerCase();
      return ['verify', 'check', 'vérifier', 'valider', 'confirm', 'done', 'submit'].some((k) => t.includes(k));
    });
    if (verifyBtn) verifyBtn.click();
  });
  await prPage.waitForTimeout(2500);
}

async function cancelCurrentPrTask(prPage) {
  await prPage.waitForTimeout(1000);
  await prPage.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, a.btn'));
    const skipBtn = btns.find((b) => {
      const t = (b.innerText || '').trim().toLowerCase();
      return ['skip', 'cancel', 'passer', 'ignorer', 'annuler', 'refuser'].some((k) => t.includes(k));
    });
    if (skipBtn) skipBtn.click();
  });
  await prPage.waitForTimeout(2000);
}

// ============================================================================
// BOUCLE PRINCIPALE AUTONOME
// ============================================================================
(async () => {
  const startTime = Date.now();
  const state = loadState();

  console.log('==========================================================');
  console.log('🚀 Bot Cloud PR. SOCIAL (Mode Cookies uniquement SANS capture)');
  console.log('🎯 Compte IG configuré (public) | Abonnements IG uniquement');
  console.log('🛡️ Bouclier anti-rafale + Pause respiratoire 3 min / 15 tâches');
  console.log('==========================================================');

  // Vérifier si une pause anti-ban est toujours en cours depuis le relais précédent
  if (state.pausedUntil && state.pausedUntil > Date.now()) {
    const waitMs = state.pausedUntil - Date.now();
    console.log(`⏳ Pause de protection toujours active (${Math.ceil(waitMs / 60000)} min restantes)...`);
    await sleep(waitMs);
    state.pausedUntil = 0;
    state.consecutiveClickFails = 0;
    saveState(state);
  }

  const cookies = normalizeCookies(RAW_COOKIES);
  if (!cookies.length) {
    console.error('❌ Aucun cookie trouvé dans SESSION_COOKIES_JSON.');
    process.exit(1);
  }

  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  };

  if (PROXY_URL && PROXY_URL !== 'none') {
    launchOptions.proxy = { server: PROXY_URL };
    console.log(`🌐 Proxy actif : ${PROXY_URL}`);
  }

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    locale: 'fr-FR'
  });

  await context.addCookies(cookies);

  const sessionOk = await verifyInstagramSession(context);
  if (!sessionOk) {
    console.error('❌ Session Instagram invalide ou déconnectée au démarrage. Mets à jour SESSION_COOKIES_JSON.');
    state.sessionValid = false;
    saveState(state);
    await browser.close();
    process.exit(1);
  }
  console.log('✅ Session Instagram vérifiée au démarrage (DirectNav=true)');

  const prPage = await context.newPage();
  let sessionTasksDone = 0;

  while (Date.now() - startTime < MAX_RUNTIME_MS) {
    const task = await getNextInstagramTask(prPage);

    if (!task.found) {
      console.log('💤 Aucune tâche Instagram disponible pour le moment. Attente 45s...');
      await sleep(45000);
      continue;
    }

    console.log(`▶️ Tâche sélectionnée : Abonnement sur Instagram (@${task.username})`);
    const result = await executeInstagramFollow(context, task.username);

    if (result.reason === 'LOGGED_OUT') {
      console.error('🛑 Arrêt immédiat : Instagram a déconnecté la session.');
      state.sessionValid = false;
      saveState(state);
      break;
    }

    if (result.success) {
      await confirmPrTaskWithoutScreenshot(prPage);
      sessionTasksDone++;
      state.completedTotal = (state.completedTotal || 0) + 1;
      state.consecutiveClickFails = 0;
      saveState(state);

      console.log(`✅ Tâche #${task.taskId} confirmée sans capture (@${task.username})`);

      // Pause respiratoire toutes les 15 tâches
      if (sessionTasksDone % PAUSE_EVERY_N_TASKS === 0) {
        console.log(`☕ Pause respiratoire de 3 minutes après ${sessionTasksDone} tâches...`);
        await sleep(BREATHING_PAUSE_MS);
      } else {
        await sleep(randomDelay(5000, 9500));
      }
    } else {
      console.log(`🔄 Suivi non confirmé (@${task.username}) [${result.reason}] -> annulation.`);
      await cancelCurrentPrTask(prPage);

      if (result.reason === 'CLICK_NOT_CONFIRMED') {
        state.consecutiveClickFails = (state.consecutiveClickFails || 0) + 1;
        saveState(state);

        if (state.consecutiveClickFails >= 2) {
          console.log('🛡️ BOUCLIER ANTI-BAN : 2 échecs de suivi consécutifs (CLICK_NOT_CONFIRMED) -> Pause de protection de 35 minutes...');
          state.pausedUntil = Date.now() + ANTI_BAN_PAUSE_MS;
          saveState(state);
          await sleep(ANTI_BAN_PAUSE_MS);
          state.pausedUntil = 0;
          state.consecutiveClickFails = 0;
          saveState(state);
        }
      } else if (result.reason === 'NO_FOLLOW_BTN') {
        // Profil supprimé, privé inaccessible ou erreur réseau : on n'incrémente PAS le bouclier anti-ban
        state.consecutiveClickFails = 0;
        saveState(state);
        await sleep(randomDelay(3000, 5000));
      }
    }
  }

  console.log('🏁 Fin du cycle (temps limite atteint ou arrêt sécurisé). Sauvegarde de l’état...');
  saveState(state);
  await browser.close();
  process.exit(0);
})();
