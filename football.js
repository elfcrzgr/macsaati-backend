const _origLog = console.log.bind(console);
const _origErr = console.error.bind(console);
const _ts = () => new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour12: false });
console.log = (...a) => _origLog(`[${_ts()}]`, ...a);
console.error = (...a) => _origErr(`[${_ts()}]`, ...a);
console.log("🧩 SÜRÜM: 2026-12-31 favori-takim-backend | pid:", process.pid);
const fs = require('fs');
const admin = require('firebase-admin');
const apn = require('apn');
const xml2js = require('xml2js');
//const TEST_ONLY_DEVICE_ID = "A8BEC7C0-4B2A-4405-83B7-7F6182202F13"; // iOS: sadece bu cihaz ("" = herkes)
const TEST_ONLY_DEVICE_ID = ""; // iOS: sadece bu cihaz ("" = herkes)
const ANDROID_TEST_ONLY = false;  // Android: true = sadece debug build (test_live), false = tüm Android kullanıcıturkeyLeagueLogoIdları
const SEND_IOS = true;           // testte tek platformu denemek için false yapabilirsin
const SEND_ANDROID = true;
// Favori takım canlı başlangıcı: varsayılan açık. Kapatmak için: FAVORITE_TEAM_DISPATCH=0
const FAVORITE_TEAM_DISPATCH = !/^(0|false)$/i.test(String(process.env.FAVORITE_TEAM_DISPATCH || '').trim());
const LIVE_START_MAX_ATTEMPTS = 3;
const LIVE_DISPATCH_TTL_MS = 6 * 60 * 60 * 1000;
require('events').EventEmitter.defaultMaxListeners = 100;
const USE_BROADCAST = true; // true yapınca kanal sistemi devreye girer

// =========================================================================
// 🔥 AYARLAR
// =========================================================================
const IS_PRODUCTION = true;
const STATE_FILE = 'futbol_states.json';
const GITHUB_USER = "elfcrzgr";
const REPO_NAME = "macsaati-backend";
const MINUTE_MS = 60000;

// 🚨 Telegram bilgilerini koda gömme: ortam değişkeninden oku
// Termux'ta: export TELEGRAM_BOT_TOKEN="..." ; export TELEGRAM_CHAT_ID="..."
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

// 🕐 FotMob XML'indeki saatler (time ve gs) TR saatinden 1 saat geride geliyor.
// Azerbaycan-Litvanya maçıyla doğrulandı: XML 15:00 / gs 15:01:29 dedi, gerçek başlangıç 16:01 (TR).
// Bir gün FotMob düzelirse bunu 0 yapın.
// Avrupa'da kış saatine geçildiği için aradaki fark 2 saate çıktı.
const FOTMOB_TIME_OFFSET_MS = 2 * 60 * 60 * 1000; // 2 saatlik milisaniye


// 👶 U21 milli takım/lig maçları listeye alınmaz (takım adı veya lig adında "U21" / "Under 21" geçenler)
const EXCLUDE_U21 = true;
const U21_RE = /\bU[-\s]?21\b|\bunder[-\s]?21\b/i;

// 🚫 FotMob iptal edilen bazı maçlara "bitti" (F) statüsü ve 0-0 skor veriyor.
// true: bitti görünüp başlama kaydı (gs) olmayan 0-0 maçlar iptal sayılır ve listeye girmez.
// Gerçek bir 0-0 maç yanlışlıkla kaybolursa bunu false yapın.
const HIDE_FINISHED_WITHOUT_START = true;

// 👶 Genç takım maçları listeye alınmaz (lig adında ya da takım adında geçerse).
// Başka yaş grupları da çıksın isterseniz örneğin (U19|U20|U21|U23) yazın.
const EXCLUDE_YOUTH_REGEX = /\b(U[-\s]?21|under[-\s]?21)\b/i;

// 🔎 Hata ayıklama: true iken bilinmeyen statü değerlerini ve gelen yeni ligleri loglar
const DEBUG_UNKNOWN = true;
const LOG_FILTERED_LEAGUES = false;   // true yaparsan filtrelenen ligler loga yazılır

// =========================================================================
// 🔥 FIREBASE & APNs
// =========================================================================
const CATALOG_DRY_RUN = process.env.FOOTBALL_TEAMS_CATALOG_DRY_RUN === '1';
const CATALOG_ONLY = process.env.FOOTBALL_TEAMS_CATALOG_ONLY === '1';
const CATALOG_ONESHOT = CATALOG_DRY_RUN || CATALOG_ONLY;
let firebaseApp = null;
let apnProvider = null;
const HAS_SERVICE_ACCOUNT = fs.existsSync('./serviceAccountKey.json');
if (!CATALOG_DRY_RUN || HAS_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(fs.readFileSync('./serviceAccountKey.json', 'utf8'));
    firebaseApp = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: "https://macsaati-a743a-default-rtdb.europe-west1.firebasedatabase.app/"
    }, 'football_app');
    console.log("🔥 [FUTBOL] Firebase Admin başlatıldı.");

    if (!CATALOG_ONESHOT) {
        apnProvider = new apn.Provider({
            token: {
                key: __dirname + "/AuthKey_9JFB2X7TY9.p8",
                keyId: "9JFB2X7TY9",
                teamId: "9MQ7UDX75J"
            },
            production: IS_PRODUCTION
        });
    }
}









// ===== 📡 BROADCAST KANALLARI (iOS 18) =====
const http2 = require('http2');
const crypto = require('crypto');
const APNS_BUNDLE_ID = "com.elfcrzgr.macsaati";
const APNS_KEY_PATH = __dirname + "/AuthKey_9JFB2X7TY9.p8";
const APNS_KEY_ID = "9JFB2X7TY9";
const APNS_TEAM_ID = "9MQ7UDX75J";
const MANAGE_HOST = IS_PRODUCTION ? "https://api-manage-broadcast.push.apple.com:2196" : "https://api-manage-broadcast.sandbox.push.apple.com:2195";
const BROADCAST_HOST = IS_PRODUCTION ? "https://api-broadcast.push.apple.com:443" : "https://api-broadcast.sandbox.push.apple.com:443";

const matchChannels = new Map();      // maç id -> kanal id
const channelPending = new Map();     // aynı anda iki kanal oluşmasın
const endedChannels = new Set();
let channelFailUntil = 0;

let jwtCache = { token: null, at: 0 };
function apnsJwt() {
    const now = Math.floor(Date.now() / 1000);
    if (jwtCache.token && now - jwtCache.at < 50 * 60) return jwtCache.token;
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = enc({ alg: 'ES256', kid: APNS_KEY_ID });
    const body = enc({ iss: APNS_TEAM_ID, iat: now });
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), {
        key: fs.readFileSync(APNS_KEY_PATH), dsaEncoding: 'ieee-p1363'
    }).toString('base64url');
    jwtCache = { token: `${head}.${body}.${sig}`, at: now };
    return jwtCache.token;
}

function h2Request(origin, method, path, headers, body) {
    return new Promise((resolve, reject) => {
        const client = http2.connect(origin);
        let done = false;
        const finish = (fn, v) => { if (done) return; done = true; try { client.close(); } catch (e) {} fn(v); };
        client.on('error', e => finish(reject, e));
        const req = client.request({ ':method': method, ':path': path, ...headers });
        let data = '', resHeaders = {};
        req.setEncoding('utf8');
        req.on('response', h => { resHeaders = h; });
        req.on('data', c => { data += c; });
        req.on('end', () => finish(resolve, { status: resHeaders[':status'], headers: resHeaders, body: data }));
        req.on('error', e => finish(reject, e));
        req.setTimeout(10000, () => finish(reject, new Error('zaman aşımı')));
        if (body) req.write(body);
        req.end();
    });
}

async function createChannel() {
    const res = await h2Request(MANAGE_HOST, 'POST', `/1/apps/${APNS_BUNDLE_ID}/channels`, {
        authorization: `bearer ${apnsJwt()}`,
        'content-type': 'application/json',
        'apns-request-id': crypto.randomUUID()
    }, JSON.stringify({ 'message-storage-policy': 1, 'push-type': 'LiveActivity' }));
    const id = res.headers['apns-channel-id'];
    if (!id) throw new Error(`kanal oluşturulamadı HTTP ${res.status} ${res.body}`);
    return id;
}

async function sendBroadcast(channelId, aps) {
    const res = await h2Request(BROADCAST_HOST, 'POST', `/4/broadcasts/apps/${APNS_BUNDLE_ID}`, {
        authorization: `bearer ${apnsJwt()}`,
        'content-type': 'application/json',
        'apns-channel-id': channelId,
        'apns-push-type': 'liveactivity',
        'apns-topic': `${APNS_BUNDLE_ID}.push-type.liveactivity`,
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
        'apns-request-id': crypto.randomUUID()
    }, JSON.stringify({ aps }));
    if (String(res.status) !== '200') throw new Error(`HTTP ${res.status} ${res.body}`);
    return res;
}

async function ensureChannel(matchId) {
    const key = String(matchId);
    if (matchChannels.has(key)) return matchChannels.get(key);
    if (channelPending.has(key)) return channelPending.get(key);
    const p = (async () => {
        const ref = firebaseApp.database().ref(`match_channels/${key}`);
        const existing = (await ref.once('value')).val();
        if (existing) { matchChannels.set(key, existing); return existing; }
        const id = await createChannel();
        await ref.set(id);
        matchChannels.set(key, id);
        console.log(`📡 [KANAL] ${key} için kanal oluşturuldu`);
        return id;
    })().finally(() => channelPending.delete(key));
    channelPending.set(key, p);
    return p;
}

async function ensureChannelsForActiveMatches(matches) {
    if (!USE_BROADCAST) return;
    if (Date.now() < channelFailUntil) return;
    const now = Date.now();
    for (const m of matches) {
        const soon = m.status === 'inprogress' || (m.status === 'notstarted' && m.timestamp - now <= 30 * MINUTE_MS);
        if (!soon) continue;
        try { await ensureChannel(m.id); }
        catch (e) {
            console.error(`❌ [KANAL] ${m.id}: ${e.message}`);
            channelFailUntil = Date.now() + 5 * MINUTE_MS;
            return;
        }
    }
}

async function removeChannel(matchId, channelId) {
    try {
        await h2Request(MANAGE_HOST, 'DELETE', `/1/apps/${APNS_BUNDLE_ID}/channels`, {
            authorization: `bearer ${apnsJwt()}`, 'apns-channel-id': channelId
        });
    } catch (e) {}
    try { await firebaseApp.database().ref(`match_channels/${matchId}`).remove(); } catch (e) {}
    matchChannels.delete(String(matchId));
    console.log(`📡 [KANAL] ${matchId} kanalı silindi`);
}

function broadcastLiveActivity(channelId, matchId, contentState, isEnd) {
    sendBroadcast(channelId, {
        timestamp: Math.floor(Date.now() / 1000),
        event: isEnd ? 'end' : 'update',
        "content-state": contentState
    })
        .then(r => console.log(`📡 [BROADCAST] ${matchId} → ${contentState.homeScore}-${contentState.awayScore} ${contentState.matchMinute} | HTTP ${r.status}`))
        .catch(e => console.error(`❌ [BROADCAST] ${matchId}: ${e.message}`));
    if (isEnd && !endedChannels.has(channelId)) {
        endedChannels.add(channelId);
        setTimeout(() => removeChannel(matchId, channelId), 10 * MINUTE_MS);
    }
}
// ===== /BROADCAST =====













if (apnProvider) console.log(`🍏 [FUTBOL] Apple APNs hazır. (Mod: ${IS_PRODUCTION ? "CANLI" : "GELİŞTİRİCİ"})`);

// =========================================================================
// 🧠 GLOBAL HAFIZA
// =========================================================================
const previousMatchStates = new Map();
const pendingGoalCancel = new Map();
const globalFootballCache = new Map();
const dateIndex = new Map(); // tarih -> o tarihte taranan maç id'leri
const triggeredMatches = new Set();
const footballTeamsWritten = new Map(); // teamId -> name|logo|tournament
let footballTeamsCatalogLoaded = false;
let footballTeamsWriteBlocked = false;
let leagueCatalogRefreshRunning = false;
let lastLeagueCatalogRefresh = 0;
const footballTeamCatalogPriority = new Map();
let teamFollowersByTeam = {};
let teamFollowersListenerStarted = false;
const liveDispatchLocks = new Set();
const seenUnknownStatuses = new Set();
const seenUnknownLeagues = new Set();
let lastLiveRawLog = 0;
const suspectLogged = new Set();
let fotmobBlockedUntil = 0; // 403/429 sonrası geçici bekleme

const sportUpdateStatus = {
    lastQuickUpdate: 0,
    nextMatchTime: null,
    hasLiveMatch: false
};

function saveState() {
    fs.writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(previousMatchStates)));
}

function loadState() {
    if (!fs.existsSync(STATE_FILE)) return;
    try {
        const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        for (const [key, val] of Object.entries(data)) previousMatchStates.set(key, val);
        console.log(`📂 [HAFIZA-FUTBOL] ${previousMatchStates.size} maç durumu dosyadan yüklendi.`);
    } catch (e) {
        console.error("❌ Hafıza dosyası okunamadı, yeni başlatılıyor.");
    }
}

// =========================================================================
// 🌉 HARİCİ YAYINCI DOSYASI (SPOREKRANI)
// =========================================================================
let externalBroadcasters = {};

async function loadExternalBroadcasters() {
    try {
        const url = `https://raw.githubusercontent.com/${GITHUB_USER}/${REPO_NAME}/main/yayinci_bilgisi.json?t=${Date.now()}`;
        const response = await fetch(url, { signal: timeoutSignal(10000) });
        if (response.ok) {
            externalBroadcasters = await response.json();
            fs.writeFileSync('yayinci_bilgisi.json', JSON.stringify(externalBroadcasters, null, 2));
        } else {
            throw new Error(`HTTP ${response.status}`);
        }
    } catch (e) {
        if (fs.existsSync('yayinci_bilgisi.json')) {
            externalBroadcasters = JSON.parse(fs.readFileSync('yayinci_bilgisi.json', 'utf8'));
        } else {
            externalBroadcasters = {};
        }
    }
}

/*

function getBroadcasterWithFallback(sportCategory, dateStr, timeStr, homeName, awayName, fallback) {
    const cleanTime = (timeStr || "").replace(/\n?CANLI/, "").replace(/\n?MS/, "").replace('.', ':').trim();
    const [cH, cM] = cleanTime.split(':').map(Number);

    const normalizeStr = (str) => {
        if (!str) return "";
        let s = str.replace(/İ/g, 'i').replace(/I/g, 'i').replace(/Ğ/g, 'g').replace(/ğ/g, 'g')
                   .replace(/Ü/g, 'u').replace(/ü/g, 'u').replace(/Ş/g, 's').replace(/ş/g, 's')
                   .replace(/Ö/g, 'o').replace(/ö/g, 'o').replace(/Ç/g, 'c').replace(/ç/g, 'c')
                   .replace(/ı/g, 'i');
        s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        return s.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
    };

    const homeWords = normalizeStr(homeName).split(' ').filter(w => w.length >= 3);
    const awayWords = normalizeStr(awayName).split(' ').filter(w => w.length >= 3);

    const getSafeDates = (baseStr) => {
        const [y, m, d] = baseStr.split('-').map(Number);
        return [-1, 0, 1].map(offset => {
            const dateObj = new Date(y, m - 1, d + offset);
            return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
        });
    };

    for (const dateKey of getSafeDates(dateStr)) {
        const dayData = externalBroadcasters[dateKey];
        if (!dayData || !dayData.matches) continue;

        for (const m of dayData.matches) {
            if (m.spor && normalizeStr(m.spor) === normalizeStr(sportCategory)) {
                const mTime = (m.saat || "").replace('.', ':').trim();
                const [mH, mM] = mTime.split(':').map(Number);
                const mTitleClean = normalizeStr(m.mac);

                const matchHome = homeWords.length > 0 && homeWords.some(w => mTitleClean.includes(w));
                const matchAway = awayWords.length > 0 && awayWords.some(w => mTitleClean.includes(w));
                const matchScore = (matchHome ? 1 : 0) + (matchAway ? 1 : 0);

                let diff = 9999;
                if (mTime === cleanTime) {
                    diff = 0;
                } else if (!isNaN(mH) && !isNaN(cH) && !isNaN(mM) && !isNaN(cM)) {
                    diff = Math.abs((mH * 60 + mM) - (cH * 60 + cM));
                    if (diff > 1000) diff = Math.abs(diff - 1440);
                }

                if (matchScore === 2 && diff <= 300) return { kanal: m.yayin, source: "sporekrani" };
                if (matchScore === 1 && diff <= 15 && dateKey === dateStr) return { kanal: m.yayin, source: "sporekrani" };
            }
        }
    }
    return { kanal: fallback, source: "fallback" };
}

*/

function getBroadcasterWithFallback(sportCategory, dateStr, timeStr, homeName, awayName, fallback) {
    const cleanTime = (timeStr || "").replace(/\n?CANLI/, "").replace(/\n?MS/, "").replace('.', ':').trim();
    const [cH, cM] = cleanTime.split(':').map(Number);

    const normalizeStr = (str) => {
        if (!str) return "";
        let s = str.replace(/İ/g, 'i').replace(/I/g, 'i').replace(/Ğ/g, 'g').replace(/ğ/g, 'g')
                   .replace(/Ü/g, 'u').replace(/ü/g, 'u').replace(/Ş/g, 's').replace(/ş/g, 's')
                   .replace(/Ö/g, 'o').replace(/ö/g, 'o').replace(/Ç/g, 'c').replace(/ç/g, 'c')
                   .replace(/ı/g, 'i');
        s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        return s.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
    };

    const homeWords = normalizeStr(homeName).split(' ').filter(w => w.length >= 3);
    const awayWords = normalizeStr(awayName).split(' ').filter(w => w.length >= 3);

    const getSafeDates = (baseStr) => {
        const [y, m, d] = baseStr.split('-').map(Number);
        return [-1, 0, 1].map(offset => {
            const dateObj = new Date(y, m - 1, d + offset);
            const month = String(dateObj.getMonth() + 1).padStart(2, '0');
            const day = String(dateObj.getDate()).padStart(2, '0');
            return `${dateObj.getFullYear()}-${month}-${day}`;
        });
    };

    let minDiff = 9999;
    let foundBroadcaster = fallback;
    let foundSource = "fallback";
    let bestScore = 0; // 🔥 YENİ KORUMA: Eşleşmenin gücünü (1 veya 2) hafızada tutar

    for (const dateKey of getSafeDates(dateStr)) {
        const dayData = externalBroadcasters[dateKey];
        const matchesArray = Array.isArray(dayData) ? dayData : dayData?.matches;

        if (!matchesArray || !Array.isArray(matchesArray)) continue;

        for (const m of matchesArray) {
            if (m.spor && normalizeStr(m.spor) === normalizeStr(sportCategory)) {
                const mTime = (m.saat || "").replace('.', ':').trim();
                const [mH, mM] = mTime.split(':').map(Number);
                const mTitleClean = normalizeStr(m.mac);

                const matchHome = homeWords.length > 0 && homeWords.some(w => mTitleClean.includes(w));
                const matchAway = awayWords.length > 0 && awayWords.some(w => mTitleClean.includes(w));
                const matchScore = (matchHome ? 1 : 0) + (matchAway ? 1 : 0);

                let diff = 9999;
                if (mTime === cleanTime) {
                    diff = 0;
                } else if (!isNaN(mH) && !isNaN(cH) && !isNaN(mM) && !isNaN(cM)) {
                    diff = Math.abs((mH * 60 + mM) - (cH * 60 + cM));
                    if (diff > 1000) diff = Math.abs(diff - 1440);
                }

                // 1. KURAL: Her iki takımı da eşleştiren (2 puanlık) mükemmel eşleşmeler
                if (matchScore === 2) {
                    // Eski eşleşme sadece 1 puanlıksa VEYA saat farkı daha küçükse doğrudan ez!
                    if ((bestScore < 2 || diff < minDiff) && diff <= 300) {
                        minDiff = diff;
                        bestScore = 2;
                        foundBroadcaster = (m.yayin && m.yayin.trim() !== "") ? m.yayin : fallback;
                        foundSource = "sporekrani";
                    }
                } 
                // 2. KURAL: Sadece 1 takımı eşleştiren (1 puanlık) riskli/kısmi eşleşmeler
                else if (matchScore === 1 && bestScore < 2 && diff <= 15 && dateKey === dateStr) {
                    // Eğer henüz 2 puanlık mükemmel bir maç bulamadıysak ve saat farkı daha iyiyse kabul et
                    if (diff < minDiff) {
                        minDiff = diff;
                        bestScore = 1;
                        foundBroadcaster = (m.yayin && m.yayin.trim() !== "") ? m.yayin : fallback;
                        foundSource = "sporekrani";
                    }
                }
            }
        }
    }
    
    return { kanal: foundBroadcaster, source: foundSource };
}



// =========================================================================
// 🛠️ YARDIMCI FONKSİYONLAR
// =========================================================================
let lastBanAlertTime = 0;

// ⏱️ Zaman aşımı yardımcıları: tek bir takılan ağ isteği tüm döngüyü dondurmasın
function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms);
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    if (t.unref) t.unref();
    return c.signal;
}

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} ${Math.round(ms / 1000)} sn içinde yanıt vermedi`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function sendTelegram(text) {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        console.log("⚠️ [TELEGRAM] Token veya Chat ID boş. start.sh ile çalıştırın.");
        return false;
    }
    try {
        const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
            signal: timeoutSignal(10000)
        });
        const data = await res.json().catch(() => null);
        if (data && data.ok) return true;
        console.error("❌ [TELEGRAM] Hata:", data ? data.description : `HTTP ${res.status}`);
    } catch (e) {
        console.error("❌ [TELEGRAM] Bağlantı hatası:", e.message);
    }
    return false;
}

async function notifyAdminForBan(reason) {
    const now = Date.now();
    if (now - lastBanAlertTime < 1800000) return; // en fazla 30 dakikada bir mesaj
    const ok = await sendTelegram(`🚨 Maç Saati Sunucu Uyarısı\nFotMob sorunu: ${reason}`);
    if (ok) lastBanAlertTime = now;
}

async function uploadToFirebase(data) {
    try {
        await withTimeout(firebaseApp.database().ref(`matches_football`).set(data), 15000, 'Firebase yazma');
    } catch (error) {
        console.error(`❌ [FIREBASE-FUTBOL] Hata:`, error.message);
    }
}

const getTRDate = (offset = 0) => {
    const istStr = new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' });
    const ist = new Date(istStr);
    ist.setDate(ist.getDate() + offset);
    return `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, '0')}-${String(ist.getDate()).padStart(2, '0')}`;
};

function getIstanbulNow() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
}

function findNextMatchTime(cache, now = Date.now()) {
    let nextTime = null;
    for (const match of cache.values()) {
        if (match.status === 'notstarted' || match.status === 'delayed') {
            if (match.timestamp <= now) return now;
            if (!nextTime || match.timestamp < nextTime) nextTime = match.timestamp;
        }
    }
    return nextTime;
}

// =========================================================================
// ⚽ LİG YAPILANDIRMASI (FOTMOB ID'LERİ!)
// =========================================================================
// ⚠️ FotMob lig ID'leri Sofascore'dan FARKLIDIR. Aşağıdaki liste başlangıç içindir;
// DEBUG_UNKNOWN açıkken konsolda "yeni lig" olarak görünen lig ID'lerini buraya ekleyin.
// Emin olmadığım ID'lerin yanına (?) koydum, loglardan doğrulayın.
const footballLeagues = {
    47: "İngiltere Premier Lig",
    87: "İspanya La Liga",
    54: "Almanya Bundesliga",
    55: "İtalya Serie A",
    53: "Fransa Ligue 1",
    71: "Türkiye Süper Lig",
    57: "Hollanda Eredivisie",
    61: "Portekiz Primeira Liga",
    40: "Belçika Pro League",
    42: "UEFA Şampiyonlar Ligi",
    73: "UEFA Avrupa Ligi",
    10216: "UEFA Konferans Ligi",
    77: "FIFA Dünya Kupası",
    50: "UEFA EURO",
    44: "Copa America",
    289: "Afrika Uluslar Kupası",
    9806: "UEFA Uluslar Ligi",
    114: "Uluslararası Hazırlık Maçları", // (?)
    130: "MLS",
    538: "Pro League",
    268: "Série A",
    112: "Liga Profesional"
};

// Hangi ligler listede gösterilsin? Boş bırakırsanız (ALLOWED_LEAGUES.size === 0) TÜM ligler gelir.
const ALLOWED_LEAGUES = new Set(Object.keys(footballLeagues).map(Number));
// Bu ülke kodlarındaki (FotMob "ccode") tüm ligler ayrıca kabul edilir (ör. tüm Türkiye ligleri)
const ALLOWED_COUNTRY_CODES = new Set(["TUR"]);

const ELITE_FOOT_IDS = new Set([47, 87, 54, 55, 53, 71, 57, 61, 40, 42, 73, 10216, 77, 50, 44, 289, 9806]);
// Milli takım ligleri: bayraklar repodaki tennis/logos/<kod>.png'den gelir
const NATIONAL_LEAGUES = new Set([77, 50, 44, 289, 9806, 114]);

// FotMob grup/aşama bazlı ayrı ID'ler kullanır (ör. Uluslar Ligi A Grup 3 = 920743).
// Bu yüzden milli takım turnuvalarını ID yerine isimden yakalıyoruz.


     

const LEAGUE_NAME_RULES = [
    // 🏆 Avrupa Kupaları (^ ile baştan eşleşme)
    { re: /^(uefa )?champions league/i,      tr: "UEFA Şampiyonlar Ligi",         logoId: 42,    elite: true },
    { re: /^(uefa )?europa league/i,         tr: "UEFA Avrupa Ligi",              logoId: 73,    elite: true },
    { re: /^(uefa )?conference league/i,     tr: "UEFA Konferans Ligi",           logoId: 10216, elite: true },

    // 🏅 Süper Kupalar: SIRA ÖNEMLİ, ülkeye özel olanlar üstte, genel olan en altta
    { re: /^super ?cup/i,                    tr: "İtalya Süper Kupa",             logoId: 222,   elite: true, ccode: 'ITA' },
    { re: /^super ?cup/i,                    tr: "Suudi Arabistan Süper Kupa",    logoId: 10074, elite: true, ccode: 'KSA' },
    { re: /^super ?cup|^supercopa/i,         tr: "İspanya Süper Kupa",            logoId: 139,   elite: true, ccode: 'ESP' },
    { re: /^(dfl[- ])?super ?cup/i,          tr: "Almanya Süper Kupa",            logoId: 8924,  elite: true, ccode: 'GER' },
    { re: /^super ?cup|^troph[ée]e des champions/i, tr: "Fransa Süper Kupa",      logoId: 207,   elite: true, ccode: 'FRA' },
    { re: /^(uefa )?super cup|^süper kupa/i, tr: "UEFA Süper Kupa",               elite: true, intOnly: true },
    { re: /^super cup|^süper kupa/i,         tr: "Süper Kupa",                    elite: true },

    // 🏆 Ülke Kupaları
    { re: /^fa cup/i,                        tr: "İngiltere FA Cup",              logoId: 132,   elite: true, ccode: 'ENG' },
    { re: /^(efl cup|league cup)/i,          tr: "İngiltere Lig Kupası",          logoId: 133,   elite: true, ccode: 'ENG' },
    { re: /^community shield/i,              tr: "Community Shield",              logoId: 247,   elite: true, ccode: 'ENG' },
    { re: /^copa del rey/i,                  tr: "İspanya Kral Kupası",           logoId: 138,   elite: true, ccode: 'ESP' },
    { re: /^coppa italia/i,                  tr: "İtalya Kupası",                 logoId: 141,   elite: true, ccode: 'ITA' },
    { re: /^dfb[- ]pokal/i,                  tr: "Almanya Kupası",                logoId: 209,   elite: true, ccode: 'GER' },
    { re: /^coupe de france/i,               tr: "Fransa Kupası",                 logoId: 134,   elite: true, ccode: 'FRA' },
    { re: /^knvb/i,                          tr: "Hollanda Kupası",               logoId: 235,   elite: true, ccode: 'NED' },
    { re: /^ta[çc]a de portugal|^portugal cup/i, tr: "Portekiz Kupası",           logoId: 186,   elite: true, ccode: 'POR' },

    // 🌍 Uluslararası Turnuvalar (Kulüpler Dünya Kupası, Dünya Kupası'nın ÜSTÜNDE kalmalı)
    { re: /uefa nations league/i,            tr: "UEFA Uluslar Ligi",             logoId: 9806,  national: true, elite: true },
    { re: /club world cup/i,                 tr: "FIFA Kulüpler Dünya Kupası",    logoId: 78,    elite: true },
    { re: /world cup/i,                      tr: "FIFA Dünya Kupası",             logoId: 77,    national: true, elite: true },
    { re: /^(uefa )?euro(pean championship)?\b/i, tr: "UEFA EURO",                logoId: 50,    national: true, elite: true },
    { re: /africa cup of nations/i,          tr: "Afrika Uluslar Kupası",         logoId: 289,   national: true, elite: true },
    { re: /copa america/i,                   tr: "Copa America",                  logoId: 44,    national: true, elite: true },
    { re: /^friendlies$/i,                   tr: "Uluslararası Hazırlık Maçları", logoId: 114,   national: true, elite: false, intOnly: true },

    // ⚽ Diğer Ligler
    { re: /s[eé]rie a/i,                     tr: "Brezilya Série A",              logoId: 268,   elite: true, ccode: 'BRA' },
    { re: /\bmls\b|major league soccer/i,    tr: "MLS",                           logoId: 130,   elite: true },
    { re: /liga profesional/i,               tr: "Arjantin Liga Profesional",     logoId: 112,   elite: true, ccode: 'ARG' },
    { re: /saudi.*league|roshn.*league/i,    tr: "Suudi Arabistan Pro Lig",       logoId: 538,   elite: true }
];



// 🚫 Listelenmeyecek maçlar: (1) "U" + sayı içeren her takım/lig (U17, U19, U21, U23, Under-20...), (2) tüm kadın maçları
const YOUTH_RE = /\bU[- ]?\d{2}\b|\bunder[- ]?\d{2}\b/i;
const WOMEN_RE = /\(W\)|\bwomen'?s?\b|\bfemin|\bfemen|\bfemmin|\bkvinner\b|\bfrauen\b|\bdamen\b|\bladies\b|\bvrouwen\b|\bkad[ıi]nlar?\b|\bNWSL\b|\bWSL\b|toppserien|damallsvenskan|\bliga f\b/i;
function isExcludedMatch(homeName, awayName, leagueName) {
    const names = [homeName, awayName, leagueName].map(n => String(n || ''));
    return names.some(n => YOUTH_RE.test(n) || WOMEN_RE.test(n));
}

function matchLeagueRule(name, ccode) {
    const isInt = String(ccode || "").toUpperCase() === 'INT';
    for (const r of LEAGUE_NAME_RULES) {
        if (r.intOnly && !isInt) continue;
        if (r.ccode && r.ccode !== String(ccode || "").toUpperCase()) continue;
        if (r.re.test(String(name || "").trim())) return r;
    }
    return null;
}

function isAllowedLeague(leagueId, ccode, leagueName) {
    if (ALLOWED_LEAGUES.size === 0) return true;
    if (matchLeagueRule(leagueName, ccode)) return true;
    if (ALLOWED_LEAGUES.has(leagueId)) return true;
    if (ccode && ALLOWED_COUNTRY_CODES.has(String(ccode).toUpperCase())) return true;
    return false;
}

const getFootBroadcaster = (leagueId, hName, aName, leagueName) => {
    const hn = (hName || "").toLowerCase();
    const an = (aName || "").toLowerCase();
    const ln = (leagueName || "").toLowerCase();
    const isTurkey = hn.includes("turkey") || an.includes("turkey") || hn.includes("türkiye") || an.includes("türkiye");
    const isPlayoff = ln.includes("play-off") || ln.includes("playoff");

    if (leagueId === 77 || ln.includes("world cup qual") || ln.includes("dünya kupası eleme")) {
        if (isTurkey) return isPlayoff ? "TV8" : "TRT 1 / Tabii";
        return isPlayoff ? "Exxen" : "S Sport Plus";
    }

    const staticConfigs = {
        47: "S Sport Plus", 87: "beIN Sports", 55: "S Sport Plus", 53: "beIN Sports",
        71: "beIN Sports", 57: "beIN Sports", 40: "beIN Sports", 50: "S Sport Plus"
    };
    if (staticConfigs[leagueId]) return staticConfigs[leagueId];
    return "Resmi Yayıncı / Canlı Skor";
};

const teamTranslations = {
    "turkey": "Türkiye", "türkiye": "Türkiye", "turkiye": "Türkiye", "germany": "Almanya", "france": "Fransa",
    "england": "İngiltere", "spain": "İspanya", "italy": "İtalya", "portugal": "Portekiz",
    "netherlands": "Hollanda", "belgium": "Belçika", "switzerland": "İsviçre", "austria": "Avusturya",
    "croatia": "Hırvatistan", "denmark": "Danimarka", "sweden": "İsveç", "norway": "Norveç",
    "poland": "Polonya", "ukraine": "Ukrayna", "czech republic": "Çekya", "czechia": "Çekya",
    "serbia": "Sırbistan", "hungary": "Macaristan", "romania": "Romanya", "greece": "Yunanistan",
    "slovakia": "Slovakya", "wales": "Galler", "scotland": "İskoçya", "ireland": "İrlanda",
    "northern ireland": "Kuzey İrlanda", "albania": "Arnavutluk", "north macedonia": "Kuzey Makedonya",
    "georgia": "Gürcistan", "slovenia": "Slovenya", "iceland": "İzlanda", "finland": "Finlandiya",
    "bosnia & herzegovina": "Bosna-Hersek", "bosnia and herzegovina": "Bosna-Hersek",
    "montenegro": "Karadağ", "bulgaria": "Bulgaristan", "russia": "Rusya",
    "israel": "İsrail", "luxembourg": "Lüksemburg", "cyprus": "Kıbrıs Rum Kesimi", "andorra": "Andorra",
    "liechtenstein": "Lihtenştayn", "azerbaijan": "Azerbaycan", "malta": "Malta", "belarus": "Belarus",
    "armenia": "Ermenistan", "kazakhstan": "Kazakistan", "gibraltar": "Cebelitarık",
    "brazil": "Brezilya", "argentina": "Arjantin", "uruguay": "Uruguay", "colombia": "Kolombiya",
    "chile": "Şili", "peru": "Peru", "venezuela": "Venezuela", "paraguay": "Paraguay",
    "bolivia": "Bolivya", "ecuador": "Ekvador",
    "usa": "ABD", "united states": "ABD", "mexico": "Meksika", "canada": "Kanada",
    "costa rica": "Kosta Rika", "jamaica": "Jamaika", "panama": "Panama", "honduras": "Honduras",
    "curaçao": "Curaçao", "curacao": "Curaçao", "british virgin islands": "Britanya Virjin Adaları",
    "dominican republic": "Dominik Cumhuriyeti", "el salvador": "El Salvador",
    "cayman islands": "Cayman Adaları", "nicaragua": "Nikaragua", "haiti": "Haiti",
    "senegal": "Senegal", "morocco": "Fas", "egypt": "Mısır", "tunisia": "Tunus", "nigeria": "Nijerya",
    "cameroon": "Kamerun", "ghana": "Gana", "algeria": "Cezayir", "south africa": "Güney Afrika", "mali": "Mali",
    "cabo verde": "Yeşil Burun Adaları", "cape verde": "Yeşil Burun Adaları", "madagascar": "Madagaskar",
    "dr congo": "Demokratik Kongo", "democratic republic of the congo": "Demokratik Kongo", "guinea": "Gine",
    "lesotho": "Lesotho", "kenya": "Kenya", "benin": "Benin", "niger": "Nijer",
    "sierra leone": "Sierra Leone", "liberia": "Liberya",
    "ivory coast": "Fildişi Sahili", "cote d'ivoire": "Fildişi Sahili", "côte d'ivoire": "Fildişi Sahili",
    "south korea": "Güney Kore", "japan": "Japonya", "iran": "İran", "saudi arabia": "Suudi Arabistan",
    "qatar": "Katar", "australia": "Avustralya", "new zealand": "Yeni Zelanda", "china": "Çin",
    "india": "Hindistan", "united arab emirates": "BAE", "uae": "BAE", "iraq": "Irak", "uzbekistan": "Özbekistan",
    "jordan": "Ürdün", "maldives": "Maldivler", "afghanistan": "Afganistan", "philippines": "Filipinler",
    "guam": "Guam", "bangladesh": "Bangladeş", "pakistan": "Pakistan", "cambodia": "Kamboçya",
    "bhutan": "Butan", "indonesia": "Endonezya", "oman": "Umman", "tajikistan": "Tacikistan",
    "syria": "Suriye", "bahrain": "Bahreyn", "hong kong": "Hong Kong", "mongolia": "Moğolistan",
    "thailand": "Tayland", "kuwait": "Kuveyt", "myanmar": "Myanmar", "lithuania": "Litvanya" , "Latvia": "Letonya", 
    "Rwanda": "Ruanda", "Faroe Islands": "Forea Adaları", "Estonia": "Estonya", "san marino": "San Marino",
    "moldova": "Moldova","kosovo": "Kosova", "republic of ireland": "İrlanda", "trinidad and tobago": "Trinidad ve Tobago",
    "guatemala": "Guatemala", "cuba": "Küba", "suriname": "Sürinam", "burkina faso": "Burkina Faso", "equatorial guinea": "Ekvator Ginesi", "gambia": "Gambiya",
    "mauritania": "Moritanya", "guinea-bissau": "Gine-Bissau", "angola": "Angola", "tanzania": "Tanzanya", "uganda": "Uganda", "zambia": "Zambiya",
    "singapore": "Singapur", "malaysia": "Malezya", "vietnam": "Vietnam", "turkmenistan": "Türkmenistan", "kyrgyzstan": "Kırgızistan",
    "palestine": "Filistin", "lebanon": "Lübnan"
};

const translateTeam = (name) => {
    if (!name) return name;
    const lowerName = name.toLowerCase().trim();
    if (teamTranslations[lowerName]) return teamTranslations[lowerName];
    for (const [eng, tr] of Object.entries(teamTranslations)) {
        const regex = new RegExp(`\\b${eng}\\b`, 'i');
        if (regex.test(name)) return name.replace(regex, tr);
    }
    return name;
};

// Tam takım kataloğu: footballLeagues + isAllowedLeague'in kabul ettiği ek lig/kupa ID'leri.
// Puan yüksek olan turnuva adı katalogda kalır (lig, kupadan önce).
const CATALOG_LEAGUE_EXTRAS = [
    { id: 165, tournament: "Türkiye 1. Lig", priority: 90, national: false },
    { id: 151, tournament: "Türkiye Kupası", priority: 40, national: false },
    { id: 166, tournament: "Türkiye Süper Kupa", priority: 40, national: false },
    { id: 9807, tournament: "UEFA Uluslar Ligi", priority: 80, national: true },
    { id: 9808, tournament: "UEFA Uluslar Ligi", priority: 80, national: true },
    { id: 9809, tournament: "UEFA Uluslar Ligi", priority: 80, national: true },
    { id: 10611, tournament: "UEFA Şampiyonlar Ligi", priority: 55, national: false },
    { id: 10613, tournament: "UEFA Avrupa Ligi", priority: 55, national: false },
    { id: 10615, tournament: "UEFA Konferans Ligi", priority: 55, national: false },
    { id: 132, tournament: "İngiltere FA Cup", priority: 40, national: false },
    { id: 133, tournament: "İngiltere Lig Kupası", priority: 40, national: false },
    { id: 138, tournament: "İspanya Kral Kupası", priority: 40, national: false },
    { id: 141, tournament: "İtalya Kupası", priority: 40, national: false },
    { id: 209, tournament: "Almanya Kupası", priority: 40, national: false },
    { id: 134, tournament: "Fransa Kupası", priority: 40, national: false },
    { id: 235, tournament: "Hollanda Kupası", priority: 40, national: false },
    { id: 186, tournament: "Portekiz Kupası", priority: 40, national: false },
    { id: 78, tournament: "FIFA Kulüpler Dünya Kupası", priority: 50, national: false }
];
const CATALOG_REFRESH_MS = 24 * 60 * 60 * 1000;
const CATALOG_FETCH_GAP_MS = 700;

const nationalTeamCodes = {
    "turkey": "tr", "türkiye": "tr", "turkiye": "tr", "germany": "de", "france": "fr", "england": "en",
    "spain": "es", "italy": "it", "portugal": "pt", "netherlands": "nl", "belgium": "be",
    "switzerland": "ch", "austria": "at", "croatia": "hr", "brazil": "br", "argentina": "ar",
    "usa": "us", "united states": "us", "mexico": "mx", "ecuador": "ec", "south korea": "kr", "japan": "jp",
    "uruguay": "uy", "colombia": "co", "chile": "cl", "peru": "pe", "venezuela": "ve",
    "paraguay": "py", "bolivia": "bo", "canada": "ca", "costa rica": "cr", "jamaica": "jm",
    "senegal": "sn", "morocco": "ma", "egypt": "eg", "tunisia": "tn", "nigeria": "ng",
    "cameroon": "cm", "ghana": "gh", "ivory coast": "ci", "algeria": "dz", "australia": "au",
    "iran": "ir", "saudi arabia": "sa", "qatar": "qa", "denmark": "dk", "sweden": "se",
    "norway": "no", "poland": "pl", "ukraine": "ua", "czech republic": "cz", "czechia": "cz", "serbia": "rs",
    "hungary": "hu", "romania": "ro", "greece": "gr", "slovakia": "sk", "wales": "wa",
    "scotland": "sc", "ireland": "ie", "albania": "al", "north macedonia": "mk", "georgia": "ge",
    "slovenia": "si", "iceland": "is", "finland": "fi", "bosnia & herzegovina": "ba",
    "bosnia and herzegovina": "ba", "new zealand": "nz"
};

// =========================================================================
// 🔥 FOTMOB: LOGO, DURUM, DAKİKA
// =========================================================================
const fotmobTeamLogo = (id) => `https://images.fotmob.com/image_resources/logo/teamlogo/${id}.png`;
const fotmobLeagueLogo = (id) => `https://images.fotmob.com/image_resources/logo/leaguelogo/${id}.png`;
function turkeyLeagueLogoId(name, ccode) {
    if (String(ccode).toUpperCase() !== 'TUR') return null;
    const n = String(name || '').toLowerCase();
    if (/s[üu]per l[iı]g/.test(n)) return 71;
    if (/1\.?\s?lig|first league/.test(n)) return 165;
    if (/^cup\b|turkish cup|t[üu]rkiye kupas/.test(n)) return 151;
    return null;
}
function turkeyLeagueName(name, ccode) {
    return turkeyLeagueLogoId(name, ccode) === 151 ? "Türkiye Kupası" : null;
}


const flagLogo = (code) => `https://raw.githubusercontent.com/${GITHUB_USER}/${REPO_NAME}/main/tennis/logos/${code}.png`;

// "04.10.2026 20:45" | "20:45" -> { date: "2026-10-04", time: "20:45" }
function parseFotMobTime(rawTime, fallbackDate) {
    let date = fallbackDate;
    let time = "00:00";
    const str = String(rawTime || "").trim();

    const dm = str.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    if (dm) date = `${dm[3]}-${dm[2]}-${dm[1]}`;

    const tm = str.match(/(\d{1,2})[:.](\d{2})(?!.*\d{1,2}[:.]\d{2})/);
    if (tm) time = `${tm[1].padStart(2, '0')}:${tm[2]}`;

    return { date, time };
}

// Eski Sofascore'daki statusCode değerleri: 6 = 1. yarı, 7 = 2. yarı, 31 = devre arası
function estimateMinute(elapsedMin) {
    const e = Math.max(0, elapsedMin);
    if (e <= 50) return { code: 6, min: e + 1, label: `${e + 1}'` };
    if (e <= 63) return { code: 31, min: 45, label: "İY" };
    const m = Math.max(46, e - 17);
    if (m <= 90) return { code: 7, min: m, label: `${m}'` };
    return { code: 7, min: 90, label: "90+'" };
}

// "04.10.2026 15:01:29" (İstanbul saati) -> ms. FotMob'un 'gs' alanı maçın GERÇEK başlama zamanıdır.
function parseGameStart(gs) {
    const m = String(gs || "").match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return null;
    const ms = new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4].padStart(2, '0')}:${m[5]}:${m[6] || '00'}+03:00`).getTime();
    return isNaN(ms) ? null : ms + FOTMOB_TIME_OFFSET_MS;
}

const actualStartById = new Map(); // maç id -> gerçek başlama zamanı (ms)

function normalizeStatus(attr, startMs) {
    const raw = String(attr.Status ?? attr.status ?? '').trim().toUpperCase();

    // 1. İPTAL / ERTELENME (Sadece FotMob "İptal/Ertelenmiş" dediyse)
    if (['C', 'CANC', 'CANCELED', 'CANCELLED', 'CAN', 'A', 'ABD', 'AB', 'ABAN'].includes(raw)) return { status: 'canceled', code: 0, label: '', min: 0 };
    if (['P', 'PP', 'POSTP', 'POSTPONED'].includes(raw)) return { status: 'postponed', code: 0, label: '', min: 0 };

    // 2. MAÇ BİTTİ (Sadece FotMob "Maç Bitti" (FT, F, AET) statüsü yolladıysa)
    if (['F', 'FT', 'AET', 'PEN_RES', 'AP'].includes(raw)) {
        return { status: 'finished', code: 100, label: 'MS', min: 90 };
    }

    if (startMs - Date.now() > 30 * 60000 && !['F','FT','AET','PEN_RES','AP'].includes(raw)) {
    return { status: 'notstarted', code: 0, label: '', min: 0 };
}
    
    
    // 3. DEVRE ARASI (Sadece FotMob "HT" statüsü yolladıysa)
    if (raw === 'HT' || String(attr.sId) === '10') {
        return { status: 'inprogress', code: 31, label: 'İY', min: 45 };
    }

    // 4. PENALTILAR (Sadece FotMob "PEN" statüsü yolladıysa)
    if (raw === 'PEN') {
        return { status: 'inprogress', code: 7, label: 'PEN', min: 120 };
    }

    // 5. BAŞLAMAMIŞ MAÇLAR (FotMob "NS" diyorsa maç başlamamıştır)
    if (raw === 'NS' || raw === '') {
        return { status: 'notstarted', code: 0, label: '', min: 0 };
    }

    // --- BURADAN İTİBAREN CANLI KRONOMETRE (Sıfır tahmin, sıfır sınır) ---
    
    
    const HOUR = 3600000;
// Damga ancak maçın planlanan başlangıcına yakınsa ve gelecekte değilse geçerlidir
const valid = (ms, maxAgeMs) => {
    if (!ms) return null;
    const age = Date.now() - ms;
    if (age < -60000 || age > maxAgeMs) return null;      // gelecekte ya da çok eski
    if (Math.abs(ms - startMs) > 4 * HOUR) return null;   // planlanan saatten çok uzak
    return ms;
};
const gsMs  = valid(parseGameStart(attr.gs),  3 * HOUR);  // 1. yarı
const shsMs = valid(parseGameStart(attr.shs), 2.5 * HOUR); // 2. yarı
const eh1Ms = valid(parseGameStart(attr.eh1), 2 * HOUR);  // 1. uzatma
const eh2Ms = valid(parseGameStart(attr.eh2), 1 * HOUR);  // 2. uzatma

    
    // FotMob'un yolladığı resmi ilave süreler
    const ijtParts = String(attr.ijt ?? '').split(',').map(x => parseInt(x, 10) || 0);
    const inj1 = ijtParts[0] || 0; 
    const inj2 = ijtParts[1] || 0; 

    // 2. Uzatma Devresi
    if (eh2Ms) {
        let m = 106 + Math.max(0, Math.floor((Date.now() - eh2Ms) / 60000));
        return { status: 'inprogress', code: 7, label: `${m}'`, min: m, inj1, inj2 };
    }

    // 1. Uzatma Devresi
    if (eh1Ms || raw === 'ET') {
        // Eğer FotMob damga yollamayıp sadece "ET" statüsü yolladıysa 'UZ' yaz, yolladıysa saydır
        if (!eh1Ms) return { status: 'inprogress', code: 7, label: 'UZ', min: 120 };
        let m = 91 + Math.max(0, Math.floor((Date.now() - eh1Ms) / 60000));
        return { status: 'inprogress', code: 7, label: `${m}'`, min: m, inj1, inj2 };
    }

    // İkinci Yarı
    if (shsMs) {
        let m = 46 + Math.max(0, Math.floor((Date.now() - shsMs) / 60000));
        return { status: 'inprogress', code: 7, label: `${m}'`, min: m, inj1, inj2 };
    }

    // İlk Yarı
    if (gsMs) {
        let m = 1 + Math.max(0, Math.floor((Date.now() - gsMs) / 60000));
        return { status: 'inprogress', code: 6, label: `${m}'`, min: m, inj1, inj2 };
    }

    // FotMob maça "Canlı" (S) statüsü vermiş ama hiçbir başlama damgası (gs) yollamamışsa
    // KAFAMIZA GÖRE 1' YAZIP BAŞLATMIYORUZ! FotMob düdük çaldığını kanıtlayana kadar başlamadı sayıyoruz.
    return { status: 'notstarted', code: 0, label: '', min: 0 };
}



// 🔥 FOTMOB XML VERİ ÇEKME. Hata olursa null, gerçekten boşsa [] döner.
async function fetchFotMobMatches(dateStr) {
    if (Date.now() < fotmobBlockedUntil) return null;
    try {
        await new Promise(r => setTimeout(r, Math.floor(Math.random() * 500) + 200));

        const formattedDate = dateStr.replace(/-/g, '');
        const url = `https://api3.fotmob.com/matches?date=${formattedDate}&tz=10800000&tzone=Europe%2FIstanbul`;

        const response = await fetch(url, {
            signal: timeoutSignal(15000),
            headers: {
                "Host": "api3.fotmob.com",
                "fotmob-version": "1243.0",
                "Accept": "application/xml, text/xml, */*",
                "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 FotMob",
                "Accept-Language": "tr-TR,tr;q=0.9",
                "Connection": "keep-alive"
            }
        });

                if (!response.ok) {
            if (response.status === 404) return [];
            console.log(`⚠️ FotMob reddi (HTTP ${response.status}) -> ${dateStr}`);
            if (response.status === 403 || response.status === 429) {
                fotmobBlockedUntil = Date.now() + 10 * MINUTE_MS;
                console.log("⛔ FotMob istekleri 10 dakika durduruldu.");
            }
            notifyAdminForBan(`HTTP ${response.status}`);
            return null;
        }

        const xmlText = await response.text();

        return await new Promise((resolve) => {
            xml2js.parseString(xmlText, { explicitArray: false }, (err, result) => {
                if (err || !result || !result.live || !result.live.exmatches) return resolve([]);

                let leagues = result.live.exmatches.league;
                if (!leagues) return resolve([]);
                if (!Array.isArray(leagues)) leagues = [leagues];

                const parsed = [];

                leagues.forEach(league => {
                    const lAttr = league.$ || {};
                    const leagueId = Number(lAttr.id);
                    const ccode = lAttr.ccode || lAttr.country || "";

                    let matches = league.match;
                    if (!matches) return;
                    if (!Array.isArray(matches)) matches = [matches];

                    if (EXCLUDE_U21 && U21_RE.test(String(lAttr.name || ''))) return;
                    const rule = matchLeagueRule(lAttr.name, ccode);
                    if (!isAllowedLeague(leagueId, ccode, lAttr.name)) {
                        if (LOG_FILTERED_LEAGUES && !seenUnknownLeagues.has(leagueId)) {
                            seenUnknownLeagues.add(leagueId);
                            console.log(`🔎 [LİG] Filtrelendi: id=${leagueId} | ${lAttr.name} | ccode=${ccode}`);
                        }
                        return;
                    }

                    if (EXCLUDE_YOUTH_REGEX.test(String(lAttr.name || ''))) return;

                    matches.forEach(m => {
                        const attr = m.$ || {};
                        if (isExcludedMatch(attr.hTeam, attr.aTeam, lAttr.name)) return;
                        if (EXCLUDE_YOUTH_REGEX.test(String(attr.hTeam || '')) || EXCLUDE_YOUTH_REGEX.test(String(attr.aTeam || ''))) return;
                        if (EXCLUDE_U21 && (U21_RE.test(String(attr.hTeam || '')) || U21_RE.test(String(attr.aTeam || '')))) return;
                        const parsedT = parseFotMobTime(attr.time, dateStr);
                        const rawStartMs = new Date(`${parsedT.date}T${parsedT.time}:00+03:00`).getTime();
                        if (isNaN(rawStartMs)) return;
                        const startMs = rawStartMs + FOTMOB_TIME_OFFSET_MS;
                        // Uygulamada ve yayıncı eşleştirmesinde görünen tarih/saat düzeltilmiş (TR) saattir
                        const sd = new Date(startMs);
                        const date = sd.toLocaleDateString('en-CA', { timeZone: 'Europe/Istanbul' });
                        const time = sd.toLocaleTimeString('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

                        const st = normalizeStatus(attr, startMs);
                       if (st.status === 'canceled' || st.status === 'postponed') {
                        console.log(`🚫 [ELENDİ] ${attr.hTeam}-${attr.aTeam} | ${JSON.stringify(attr)}`);
                        return;
                        }

                        if (DEBUG_UNKNOWN && st.status === 'inprogress' && Date.now() - lastLiveRawLog > 55000) {
                            lastLiveRawLog = Date.now();
                            console.log(`🔎 [CANLI-HAM] ${attr.hTeam} - ${attr.aTeam} | ${JSON.stringify(attr)} | hesaplanan: ${st.label}`);
                        }

                        parsed.push({
                            id: Number(attr.id),
                            leagueId,
                            rule,
                            leagueName: lAttr.name || "Futbol",
                            ccode,
                            home: { id: Number(attr.hId), name: attr.hTeam || "" },
                            away: { id: Number(attr.aId), name: attr.aTeam || "" },
                            hScoreRaw: attr.hScore,
                            aScoreRaw: attr.aScore,
                            st,
                          actualStartMs: (st.status === 'inprogress') ? (parseGameStart(attr.shs) || parseGameStart(attr.gs)) : null,
                            date, time, startMs
                        });
                    });
                });

                console.log(`📊 [${dateStr}] FotMob: ${leagues.length} lig geldi, ${parsed.length} maç kabul edildi.`);
                resolve(parsed);
            });
        });
        } catch (e) {
    console.error("❌ FotMob çekme hatası:", e.message, "| sebep:", e.cause ? (e.cause.code || e.cause.message) : "yok");
    notifyAdminForBan(`Bağlantı hatası: ${e.message}`);
    return null;
}
}

// =========================================================================
// 🔔 BİLDİRİM KONTROLÜ VE GÖNDERME
// =========================================================================
const lastNotificationTime = new Map();

async function sendPush(id, title, body, imageUrl = null, matchData = null) {
    const now = Date.now();
    const lastTime = lastNotificationTime.get(id) || 0;
    if (now - lastTime < 15000) return;

    try {
        const payload = {
            notification: { title: title, body: body },
            data: { matchId: String(id), type: "match_update", title: String(title), body: String(body), imageUrl: imageUrl || "" },
            apns: { headers: { "apns-push-type": "alert", "apns-priority": "10" }, payload: { aps: { alert: { title: title, body: body }, "mutable-content": 1, sound: "default", category: "MATCH_UPDATE" }, matchId: String(id), type: "match_update" } }
        };

        if (FAVORITE_TEAM_DISPATCH) {
            const homeTeamId = Number(matchData?.homeTeam?.id) || 0;
            const awayTeamId = Number(matchData?.awayTeam?.id) || 0;
            const parts = [`'match_${id}' in topics`];
            if (homeTeamId > 0) parts.push(`'team_${homeTeamId}' in topics`);
            if (awayTeamId > 0 && awayTeamId !== homeTeamId) parts.push(`'team_${awayTeamId}' in topics`);
            payload.condition = parts.join(' || ');
        } else {
            payload.topic = `match_${id}`;
        }

        if (matchData) {
            const hName = String(matchData.homeTeam?.name || "Ev Sahibi");
            const aName = String(matchData.awayTeam?.name || "Deplasman");

            payload.data.homeName = hName; payload.data.awayName = aName;
            payload.data.homeScore = String(matchData.homeScore || "-"); payload.data.awayScore = String(matchData.awayScore || "-");
            payload.data.homeLogo = String(matchData.homeTeam?.logo || ""); payload.data.awayLogo = String(matchData.awayTeam?.logo || "");
            payload.data.status = String(matchData.status || "inprogress"); payload.data.timeOrMinute = String(matchData.liveMinute || "");

            payload.apns.payload.homeName = hName; payload.apns.payload.awayName = aName;
            payload.apns.payload.homeLogo = String(matchData.homeTeam?.logo || ''); payload.apns.payload.awayLogo = String(matchData.awayTeam?.logo || '');
            payload.apns.payload.homeTeamId = String(matchData.homeTeam?.id || '0'); payload.apns.payload.awayTeamId = String(matchData.awayTeam?.id || '0');
        }

        if (imageUrl) {
            payload.apns.fcmOptions = { imageUrl: imageUrl };
            payload.android = { notification: { imageUrl: imageUrl } };
        }

        await withTimeout(firebaseApp.messaging().send(payload), 10000, 'FCM gönderimi');
        lastNotificationTime.set(id, now);
        console.log(`✅ [BİLDİRİM] ${title}: ${body}`);
    } catch (e) {
        console.error("❌ Bildirim Hatası:", e.message);
    }
}

// ⚽ Gol atan oyuncu: gol anında 1 ek istek (maç detayı). Alınamazsa null döner, bildirimde takım adı kullanılır.
// ⚠️ Bu uç noktanın biçimi doğrulanmadı: ilk denemede konsola ne geldiğini yazar.
const goalWarned = new Set();
function goalWarn(msg) {
    const k = msg.slice(0, 40);
    if (goalWarned.has(k)) return; // aynı uyarıyı tekrar tekrar basma
    goalWarned.add(k);
    console.log(`⚠️ [GOL-DETAY] ${msg}`);
}

// 1) Mobil API
async function fetchEventsFromMobileApi(matchId) {
    const res = await fetch(`https://api3.fotmob.com/matchDetails?matchId=${matchId}`, {
        signal: timeoutSignal(5000),
        headers: {
            "Host": "api3.fotmob.com",
            "fotmob-version": "1243.0",
            "Accept": "application/json, application/xml, */*",
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 FotMob",
            "Accept-Language": "tr-TR,tr;q=0.9"
        }
    });
    const text = await res.text();
    if (!res.ok) { goalWarn(`mobil API HTTP ${res.status} | ${text.slice(0, 150)}`); return null; }
    let data = null;
    try { data = JSON.parse(text); } catch (e) {}
    if (!data) { goalWarn(`mobil API JSON değil, ilk 200 karakter: ${text.slice(0, 200)}`); return null; }
    const ev = data?.content?.matchFacts?.events?.events || data?.events;
    if (!Array.isArray(ev)) { goalWarn(`mobil API'de olay listesi yok. Anahtarlar: ${Object.keys(data).join(', ')}`); return null; }
    return ev;
}

// 2) Yedek: sitenin maç sayfasındaki gömülü JSON (__NEXT_DATA__).
// Not: FotMob'un kullanım şartları otomatik erişimi yasaklıyor, gol başına tek istekle sınırlı tutuldu.
async function fetchEventsFromWebPage(matchId) {
    const res = await fetch(`https://www.fotmob.com/match/${matchId}`, {
        signal: timeoutSignal(5000),
        headers: {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "tr-TR,tr;q=0.9"
        }
    });
    const html = await res.text();
    if (!res.ok) { goalWarn(`web sayfası HTTP ${res.status}`); return null; }
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) { goalWarn("web sayfasında __NEXT_DATA__ bulunamadı"); return null; }
    let d = null;
    try { d = JSON.parse(m[1]); } catch (e) { goalWarn("__NEXT_DATA__ JSON okunamadı"); return null; }
    const content = d?.props?.pageProps?.content;
    const ev = content?.matchFacts?.events?.events;
    if (!Array.isArray(ev)) { goalWarn(`web sayfasında olay listesi yok. content anahtarları: ${Object.keys(content || {}).join(', ')}`); return null; }
    return ev;
}

/*

async function fetchGoalScorerOnce(matchId, totalGoals) {
    let events = null;
    try { events = await fetchEventsFromMobileApi(matchId); } catch (e) { goalWarn(`mobil API hatası: ${e.message}`); }
    if (!events) {
        try { events = await fetchEventsFromWebPage(matchId); } catch (e) { goalWarn(`web sayfası hatası: ${e.message}`); }
    }
    if (!events) return { name: null, complete: true };

    const goals = events.filter(e => e && String(e.type).toLowerCase() === 'goal');
    if (goals.length === 0) return { name: null, complete: false };

    goals.sort((a, b) => ((a.time || 0) + (a.overloadTime || 0) / 100) - ((b.time || 0) + (b.overloadTime || 0) / 100));
    const last = goals[goals.length - 1];
    let name = last.player?.name || last.nameStr || last.fullName || null;
    // FotMob bazen oyuncu belli olana kadar "<TBD>" gibi yer tutucu verir: bunu isim sayma, tekrar dene
    if (name && (/[<>]/.test(name) || /^\s*(tbd|unknown|n\/a|\?)\s*$/i.test(name))) {
        goalWarn(`Gol atan henüz belli değil (yer tutucu: ${name}), tekrar denenecek`);
        name = null;
    }
    if (!name) return { name: null, complete: false };
    if (last.ownGoal || last.isOwnGoal) name += " (K.K.)";
    return { name, complete: goals.length >= totalGoals };
}

async function fetchGoalScorer(matchId, totalGoals) {
    try {
        let r = { name: null, complete: false };
        // Gol hemen yayınlanmayabilir ya da oyuncu henüz atanmamış olabilir: en fazla 3 deneme (0, +7, +14 sn)
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await new Promise(res => setTimeout(res, 7000));
            r = await fetchGoalScorerOnce(matchId, totalGoals);
            if (r.name) { console.log(`🧑 [GOL-DETAY] Gol atan: ${r.name}${attempt > 0 ? ` (${attempt + 1}. denemede)` : ''}`); return r.name; }
            if (r.complete) break; // istek hatası vb.: tekrar denemenin anlamı yok
        }
        console.log("🧑 [GOL-DETAY] Gol atan alınamadı, takım adı kullanılacak");
        return null;
    } catch (e) {
        console.log(`⚠️ [GOL-DETAY] Alınamadı: ${e.message}`);
        return null;
    }
}
*/

// 1. GOL ATAN VE GERÇEK DAKİKAYI GETİREN FONKSİYONLAR
async function fetchGoalScorerOnce(matchId, totalGoals) {
    let events = null;
    try { events = await fetchEventsFromMobileApi(matchId); } catch (e) { goalWarn(`mobil API hatası: ${e.message}`); }
    if (!events) {
        try { events = await fetchEventsFromWebPage(matchId); } catch (e) { goalWarn(`web sayfası hatası: ${e.message}`); }
    }
    if (!events) return { name: null, min: null, complete: true };

    const goals = events.filter(e => e && String(e.type).toLowerCase() === 'goal');
    if (goals.length === 0) return { name: null, min: null, complete: false };

    goals.sort((a, b) => ((a.time || 0) + (a.overloadTime || 0) / 100) - ((b.time || 0) + (b.overloadTime || 0) / 100));
    const last = goals[goals.length - 1];
    
    let name = last.player?.name || last.nameStr || last.fullName || null;
    let min = last.time || null; // 🔥 İŞTE BURASI: Gerçek gol dakikası!

    // FotMob bazen oyuncu belli olana kadar "<TBD>" gibi yer tutucu verir
    if (name && (/[<>]/.test(name) || /^\s*(tbd|unknown|n\/a|\?)\s*$/i.test(name))) {
        goalWarn(`Gol atan henüz belli değil (yer tutucu: ${name}), tekrar denenecek`);
        name = null;
    }
    if (!name) return { name: null, min: null, complete: false };
    if (last.ownGoal || last.isOwnGoal) name += " (K.K.)";
    
    return { name, min, complete: goals.length >= totalGoals };
}

async function fetchGoalScorer(matchId, totalGoals) {
    try {
        let r = { name: null, min: null, complete: false };
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await new Promise(res => setTimeout(res, 7000));
            r = await fetchGoalScorerOnce(matchId, totalGoals);
            
            // DÜZELTME BURADA: Sadece isim gelmesi yetmez, 
            // listedeki gol sayısı güncel skora ulaşmışsa (complete: true) ismi kabul et.
            if (r.complete && r.name) { 
                console.log(`🧑 [GOL-DETAY] Gol: ${r.name} (${r.min}')`); 
                return { name: r.name, min: r.min }; 
            }
        }
        
        // 3 deneme sonunda API hala yeni golü listeye eklemediyse, 
        // eski golcüyü (Lukaku) yollamak yerine takım adını (Fenerbahçe) kullandır.
        console.log("🧑 [GOL-DETAY] Yeni gol atan listeye zamanında düşmedi, takım adı kullanılacak");
        return { name: null, min: null };
    } catch (e) {
        console.log(`⚠️ [GOL-DETAY] Alınamadı: ${e.message}`);
        return { name: null, min: null };
    }
}



function buildLiveActivityNotification(rawPayload) {
    const notification = new apn.Notification();
    notification.rawPayload = rawPayload;
    notification.topic = "com.elfcrzgr.macsaati.push-type.liveactivity";
    notification.pushType = "liveactivity";
    notification.priority = 10;

    if (typeof notification.headers === 'function') {
        const originalHeadersFn = notification.headers.bind(notification);
        notification.headers = function () {
            const h = originalHeadersFn();
            h["apns-push-type"] = "liveactivity";
            h["apns-priority"] = "10";
            return h;
        };
    }
    return notification;
}

async function checkAndSendNotifications(newMatches) {
    for (const match of newMatches) {
        const matchIdStr = String(match.id);
        const prev = previousMatchStates.get(matchIdStr) || {
            status: null, homeScore: 0, awayScore: 0, hasNotifiedStart: false, hasNotifiedHT: false, hasNotifiedSH: false, hasNotifiedFinished: false,
            hasNotifiedInjuryTime1: false, hasNotifiedInjuryTime2: false, hasNotifiedETWait: false, hasNotifiedETHT: false, hasNotifiedETSH: false, hasNotifiedPenalties: false, lastMinute: 0, liveMinuteStr: ""
        };

        let currH = parseInt(match.homeScore) || 0;
        let currA = parseInt(match.awayScore) || 0;
        const notifAwayScore = String(match.awayScore).replace('\n', ' ');
        const liveMin = match.liveMinute || "";
        const tObj = match.timeObj || {};
        let currentMinNum = tObj.currentMinute || 0;

        // Skor geri düşerse (veri hatası) eski skoru koru
        if (match.status === 'inprogress' && currentMinNum > 0 && prev.lastMinute > 0 && currentMinNum < prev.lastMinute) {
            currH = prev.homeScore; currA = prev.awayScore; match.homeScore = String(currH); match.awayScore = String(currA); currentMinNum = prev.lastMinute;
        }

        const statusType = match.status;
        const isLive = statusType === 'inprogress';
        const isFinished = ['finished', 'ended', 'closed'].includes(statusType);
        const minuteChanged = liveMin !== prev.liveMinuteStr;
        const scoreChanged = currH !== prev.homeScore || currA !== prev.awayScore;
        const statusChanged = statusType !== prev.status;
        
        
       const chId = matchChannels.get(matchIdStr);
// ---- Live Activity güncellemeleri ----
        if ((isLive || isFinished) && (minuteChanged || scoreChanged || statusChanged)) {
            if (USE_BROADCAST && chId && (isFinished || liveMin)) {
                broadcastLiveActivity(chId, matchIdStr, {
                    homeScore: currH, awayScore: currA,
                    matchMinute: isFinished ? "MS" : String(liveMin)
        }, isFinished);
    }



           
            let tokensObj = null;
            try {
                const snapshot = await withTimeout(firebaseApp.database().ref(`live_activity_tokens/${matchIdStr}`).once('value'), 8000, 'Token okuma');
                tokensObj = snapshot.val();
            } catch (e) {
                console.error(`❌ Live Activity token okunamadı (${matchIdStr}):`, e.message);
            }

            if (tokensObj) {
                const promises = Object.keys(tokensObj).map(async (deviceToken) => {
                    const notification = buildLiveActivityNotification({
                        aps: {
                            timestamp: Math.floor(Date.now() / 1000),
                            event: isFinished ? 'end' : 'update',
                            "content-state": { homeScore: currH, awayScore: currA, matchMinute: isFinished ? "MS" : String(liveMin) }
                        }
                    });

                    try {
                        const result = await withTimeout(apnProvider.send(notification, deviceToken), 8000, 'APNs');
                        if (result.failed.length > 0) {
                            const err = result.failed[0];
                            const errorReason = err.response ? err.response.reason : err.error;
                            console.log(`❌ APNs Hata (${matchIdStr}): Token reddedildi. Sebep: ${errorReason}`);
                            if (errorReason === 'BadDeviceToken' || errorReason === 'Unregistered') {
                                await firebaseApp.database().ref(`live_activity_tokens/${matchIdStr}/${deviceToken}`).remove();
                            }
                        }
                    } catch (e) {
                        console.error(`❌ APNs Sunucu Bağlantı Hatası:`, e.message);
                    }
                });
                await Promise.all(promises);
            }
        }

        // ---- Normal push bildirimleri ----
        const appTitle = "Maç Saati";
        const whistleIconUrl = "https://img.icons8.com/color/96/whistle.png";
        const substitutionBoardUrl = "https://img.icons8.com/color/96/stopwatch--v1.png";

        if (match.status === 'inprogress' && !prev.hasNotifiedStart) {
            // Sunucu yeniden başlayıp maçı ortadan yakalarsa "Maç Başladı" atma
            if (prev.status === 'notstarted' || currentMinNum <= 3) {
                await sendPush(matchIdStr, appTitle, `⚽ Maç Başladı!\n${match.homeTeam.name} - ${match.awayTeam.name}`, null, match);
            }
            prev.hasNotifiedStart = true;
        } else if (match.status === 'inprogress' && match.statusCode === 6 && tObj.injuryTime1 && !prev.hasNotifiedInjuryTime1) {
            await sendPush(matchIdStr, `İlk yarı ilave süre: +${tObj.injuryTime1}'`, `${match.homeTeam.name} - ${match.awayTeam.name}`, substitutionBoardUrl, match);
            prev.hasNotifiedInjuryTime1 = true;
        } else if (match.status === 'inprogress' && (liveMin === "İY" || match.statusCode === 31) && !prev.hasNotifiedHT) {
            await sendPush(matchIdStr, appTitle, `⏱️ İlk Yarı Sonucu\n${match.homeTeam.name} ${match.homeScore} - ${notifAwayScore} ${match.awayTeam.name}`, whistleIconUrl, match);
            prev.hasNotifiedHT = true;
        } else if (match.status === 'inprogress' && prev.hasNotifiedHT && liveMin !== "İY" && match.statusCode !== 31 && !prev.hasNotifiedSH && match.statusCode === 7) {
            await sendPush(matchIdStr, appTitle, `▶️ İkinci Yarı Başladı\n${match.homeTeam.name} ${match.homeScore} - ${notifAwayScore} ${match.awayTeam.name}`, whistleIconUrl, match);
            prev.hasNotifiedSH = true;
        } else if (match.status === 'inprogress' && match.statusCode === 7 && tObj.injuryTime2 && !prev.hasNotifiedInjuryTime2 && liveMin !== "İY") {
            await sendPush(matchIdStr, `İkinci yarı ilave süre: +${tObj.injuryTime2}'`, `${match.homeTeam.name} - ${match.awayTeam.name}`, substitutionBoardUrl, match);
            prev.hasNotifiedInjuryTime2 = true;
        } else if (isFinished && !prev.hasNotifiedFinished) {
            if (prev.status === 'inprogress') {
                await sendPush(matchIdStr, appTitle, `🏁 Maç Bitti\n${match.homeTeam.name} ${match.homeScore} - ${notifAwayScore} ${match.awayTeam.name}`, null, match);
            }
            prev.hasNotifiedFinished = true;
        }

        // ---- Gol bildirimi (VAR iptali için 2 dk bekleme mantığı korundu) ----
        if (match.status === 'inprogress' && prev.status !== null) {
            if (prev.homeScore !== currH || prev.awayScore !== currA) {
                const isGoal = (currH + currA) > (prev.homeScore + prev.awayScore);
            if (isGoal) {
                    const homeScored = currH > prev.homeScore;
                    const scoringTeam = homeScored ? match.homeTeam : match.awayTeam;
                    
                    // Gol datası artık bir obje dönüyor: { name: "Lukaku", min: 40 }
                    const goalData = (await withTimeout(fetchGoalScorer(match.id, currH + currA), 40000, 'Gol detayı').catch(() => null)) || {};
                    
                    const scorerName = goalData.name || scoringTeam.name;
                    
                    // Eğer FotMob golün GERÇEK dakikasını verdiyse onu (örn: 40') kullan, veremediyse o anki süreyi (liveMin) yedek kullan.
                    const exactGoalMinute = goalData.min ? `${goalData.min}'` : liveMin;

                    await sendPush(matchIdStr, appTitle, `⚽ Gol - ${scorerName} (${exactGoalMinute})\n${match.homeTeam.name} ${match.homeScore} - ${notifAwayScore} ${match.awayTeam.name}`, scoringTeam.logo, match);
                    pendingGoalCancel.delete(matchIdStr);
                }

                else {
                    const pending = pendingGoalCancel.get(matchIdStr);
                    if (!pending) {
                        pendingGoalCancel.set(matchIdStr, { homeScore: currH, awayScore: currA, firstSeen: Date.now() });
                        currH = prev.homeScore; currA = prev.awayScore; match.homeScore = String(currH); match.awayScore = String(currA);
                    } else if (pending.homeScore === currH && pending.awayScore === currA) {
                        if (Date.now() - pending.firstSeen >= 120000) {
                            pendingGoalCancel.delete(matchIdStr); match.homeScore = String(currH); match.awayScore = String(currA);
                        } else {
                            currH = prev.homeScore; currA = prev.awayScore; match.homeScore = String(currH); match.awayScore = String(currA);
                        }
                    } else {
                        pendingGoalCancel.delete(matchIdStr); currH = prev.homeScore; currA = prev.awayScore; match.homeScore = String(currH); match.awayScore = String(currA);
                    }
                }
            }
        }

        previousMatchStates.set(matchIdStr, {
            status: match.status, homeScore: currH, awayScore: currA, hasNotifiedStart: prev.hasNotifiedStart, hasNotifiedHT: prev.hasNotifiedHT, hasNotifiedSH: prev.hasNotifiedSH, hasNotifiedFinished: prev.hasNotifiedFinished,
            hasNotifiedInjuryTime1: prev.hasNotifiedInjuryTime1, hasNotifiedInjuryTime2: prev.hasNotifiedInjuryTime2, hasNotifiedETWait: prev.hasNotifiedETWait, hasNotifiedETHT: prev.hasNotifiedETHT, hasNotifiedETSH: prev.hasNotifiedETSH, hasNotifiedPenalties: prev.hasNotifiedPenalties,
            lastMinute: Math.max(currentMinNum, prev.lastMinute || 0), liveMinuteStr: liveMin, date: match.fixedDate || getTRDate(0)
        });
    }
    saveState();
}

/*async function triggerPushToStart(matchId) {
    const match = globalFootballCache.get(matchId);
    if (!match) return;

    const normalTokens = (await withTimeout(firebaseApp.database().ref(`push_to_start_tokens/${matchId}`).once('value'), 8000, 'Push-to-start token okuma')).val();
    const tokensToAlert = normalTokens ? [...new Set(Object.keys(normalTokens))] : [];
    if (tokensToAlert.length === 0) return;

    const cleanHomeScore = match.homeScore && match.homeScore !== "-" ? Number(match.homeScore) : 0;
    const cleanAwayScore = match.awayScore && match.awayScore !== "-" ? Number(match.awayScore) : 0;
    const cleanMinute = match.liveMinute ? String(match.liveMinute).replace("'", "") : "Canlı";

    for (const token of tokensToAlert) {
        const notification = buildLiveActivityNotification({
            aps: {
                timestamp: Math.floor(Date.now() / 1000), event: 'start', "attributes-type": "MacSaatiWidgetAttributes",
                "attributes": { "matchId": String(match.id), "homeTeamName": String(match.homeTeam.name), "awayTeamName": String(match.awayTeam.name), "leagueName": String(match.tournament || "Futbol"), "homeTeamId": match.homeTeam.id ? Number(match.homeTeam.id) : 0, "awayTeamId": match.awayTeam.id ? Number(match.awayTeam.id) : 0, "homeLogoFile": `logo_home_${match.id}.png`, "awayLogoFile": `logo_away_${match.id}.png` },
                "content-state": { "homeScore": cleanHomeScore, "awayScore": cleanAwayScore, "matchMinute": String(cleanMinute) },
                "alert": { "title": "Maç Saati", "body": `${match.homeTeam.name} - ${match.awayTeam.name} canlı takibi başladı!` }
            }
        });
        try { await withTimeout(apnProvider.send(notification, token), 8000, 'APNs'); } catch (e) {}
    }
}*/


function iosDispatchKey(deviceId, token) {
    return deviceId ? String(deviceId) : `token_${token}`;
}

function deviceIdByPushToken(globalTokens) {
    const map = new Map();
    for (const [deviceId, token] of Object.entries(globalTokens || {})) {
        if (typeof token === 'string' && token.length > 0) map.set(token, String(deviceId));
    }
    return map;
}

function iosAlreadyDispatched(rec, deviceId, token) {
    const ios = (rec && rec.ios) || {};
    if (deviceId && ios[String(deviceId)]) return true;
    if (token && ios[`token_${token}`]) return true;
    return false;
}

function iosAttemptsFor(rec, deviceId, token) {
    const attempts = (rec && rec.iosAttempts) || {};
    const deviceAttempts = deviceId ? Number(attempts[String(deviceId)] || 0) : 0;
    const tokenAttempts = token ? Number(attempts[`token_${token}`] || 0) : 0;
    return Math.max(deviceAttempts, tokenAttempts);
}

function getCachedMatch(matchId) {
    return globalFootballCache.get(matchId) || globalFootballCache.get(Number(matchId));
}

async function triggerPushToStart(matchId, options = null) {
    const match = getCachedMatch(matchId);
    const empty = { ok: 0, failed: 0, sentKeys: [], failedKeys: [] };
    if (!match) return empty;

    const db = firebaseApp.database();
    // token -> deviceId (global olanlar), maça özel olanlar deviceId'siz
    const targets = new Map();
    if (options && options.targets instanceof Map) {
        for (const [t, d] of options.targets) targets.set(t, d);
    } else {
        const [perMatchSnap, globalSnap] = await Promise.all([
            withTimeout(db.ref(`push_to_start_tokens/${matchId}`).once('value'), 8000, 'Push-to-start token okuma'),
            withTimeout(db.ref('global_push_tokens').once('value'), 15000, 'Global token okuma')
        ]);
        const globalTokens = globalSnap.val() || {};
        const deviceByToken = deviceIdByPushToken(globalTokens);
        for (const t of Object.keys(perMatchSnap.val() || {})) targets.set(t, deviceByToken.get(t) || null);
        for (const [deviceId, t] of Object.entries(globalTokens)) {
            if (typeof t === 'string' && t.length > 0) targets.set(t, deviceId);
        }
    }

    if (TEST_ONLY_DEVICE_ID) {
    for (const [t, d] of targets) {
        if (d !== TEST_ONLY_DEVICE_ID) targets.delete(t);
    }
}
    if (targets.size === 0) return empty;
    console.log(`🚀 [PUSH-TO-START] ${match.homeTeam.name} - ${match.awayTeam.name}: ${targets.size} cihaza gönderiliyor`);

    const cleanHomeScore = match.homeScore && match.homeScore !== "-" ? Number(match.homeScore) : 0;
    const cleanAwayScore = match.awayScore && match.awayScore !== "-" ? Number(match.awayScore) : 0;
    const cleanMinute = match.liveMinute
    ? String(match.liveMinute).replace("'", "")
    : (match.fixedTime || "Canlı");

    let channelId = null;
   
    if (USE_BROADCAST) {
    try { channelId = await ensureChannel(match.id); }
    catch (e) { console.error(`❌ [KANAL] ${e.message}`); }
        }
        
    
    const makeNotification = () => buildLiveActivityNotification({
        aps: {
            timestamp: Math.floor(Date.now() / 1000),
            event: 'start',
            ...(channelId ? { "input-push-channel": channelId } : {}),
            "attributes-type": "MacSaatiWidgetAttributes",
            "attributes": {
                matchId: String(match.id),
                homeTeamName: String(match.homeTeam.name),
                awayTeamName: String(match.awayTeam.name),
                leagueName: String(match.tournament || "Futbol"),
                homeTeamId: match.homeTeam.id ? Number(match.homeTeam.id) : 0,
                awayTeamId: match.awayTeam.id ? Number(match.awayTeam.id) : 0,
                homeLogoFile: `logo_home_${match.id}.png`,
                awayLogoFile: `logo_away_${match.id}.png`,
                homeLogoURL: String(match.homeTeam.logo || ""),
                awayLogoURL: String(match.awayTeam.logo || "")
            },
            "content-state": { homeScore: cleanHomeScore, awayScore: cleanAwayScore, matchMinute: String(cleanMinute) },
            "alert": { title: "Maç Saati", body: `${match.homeTeam.name} - ${match.awayTeam.name} canlı takibi başladı!` }
        }
    });

    const entries = Array.from(targets.entries());
    let ok = 0, failed = 0;
    const sentKeys = [];
    const failedKeys = [];
    for (let i = 0; i < entries.length; i += 50) {
        await Promise.all(entries.slice(i, i + 50).map(async ([token, deviceId]) => {
            const key = iosDispatchKey(deviceId, token);
            try {
                const result = await withTimeout(apnProvider.send(makeNotification(), token), 8000, 'APNs');
                if (result.failed.length > 0) {
                    failed++;
                    failedKeys.push(key);
                    const err = result.failed[0];
                    const reason = err.response ? err.response.reason : err.error;
                    if ((reason === 'BadDeviceToken' || reason === 'Unregistered') && deviceId) {
                        await db.ref(`global_push_tokens/${deviceId}`).remove();
                    }
                } else {
                    ok++;
                    sentKeys.push(key);
                }
            } catch (e) { failed++; failedKeys.push(key); }
        }));
    }
    console.log(`🚀 [PUSH-TO-START] Bitti: ${ok} başarılı, ${failed} başarısız`);
    return { ok, failed, sentKeys, failedKeys };
}


async function triggerAndroidLiveStart(matchId, topicOverride = null) {
    const match = getCachedMatch(matchId);
    if (!match) return false;
    // Test modunda (TEST_ONLY_DEVICE_ID dolu) sadece debug build'e, değilse tüm Android kullanıcılarına
    const topic = topicOverride || (ANDROID_TEST_ONLY ? "test_live" : "genel_duyurular");
    const message = {
        topic,
        data: {
            type: "LIVE_START",
            matchId: String(match.id),
            homeName: String(match.homeTeam.name),
            awayName: String(match.awayTeam.name),
            leagueName: String(match.tournament || "Futbol"),
            leagueLogo: String(match.tournamentLogo || ""),
            homeLogo: String(match.homeTeam.logo || ""),
            awayLogo: String(match.awayTeam.logo || ""),
            homeScore: (match.homeScore && match.homeScore !== "-") ? String(match.homeScore) : "0",
            awayScore: (match.awayScore && match.awayScore !== "-") ? String(match.awayScore) : "0",
            liveMinute: match.liveMinute ? String(match.liveMinute) : String(match.fixedTime || ""),
            homeTeamId: String(match.homeTeam?.id || 0),
            awayTeamId: String(match.awayTeam?.id || 0)
        },
        android: { priority: "high", ttl: 10 * 60 * 1000 }
    };
    await withTimeout(firebaseApp.messaging().send(message), 10000, 'Android canlı kart');
    console.log(`🤖 [ANDROID-CANLI] ${match.homeTeam.name} - ${match.awayTeam.name} → ${topic}`);
    return true;
}

function teamIdKey(id) {
    const n = Number(id);
    return Number.isFinite(n) && n > 0 ? String(n) : '';
}

function startTeamFollowersListener() {
    if (teamFollowersListenerStarted) return;
    teamFollowersListenerStarted = true;
    firebaseApp.database().ref('team_followers').on('value', snap => {
        teamFollowersByTeam = snap.val() || {};
    }, err => {
        console.error('❌ [FAVORİ] team_followers dinlenemedi:', err.message);
    });
}

async function loadFootballTeamsCatalog() {
    if (footballTeamsCatalogLoaded) return;
    try {
        const snap = await withTimeout(firebaseApp.database().ref('football_teams').once('value'), 15000, 'football_teams okuma');
        for (const [id, row] of Object.entries(snap.val() || {})) {
            if (!row) continue;
            footballTeamsWritten.set(String(id), `${row.name || ''}|${row.logo || ''}|${row.tournament || ''}`);
        }
        footballTeamsCatalogLoaded = true;
    } catch (e) {
        console.error('❌ [FAVORİ] football_teams okunamadı:', e.message);
        if (CATALOG_ONLY) throw e;
    }
}

async function upsertFootballTeamsFromCache() {
    if (footballTeamsWriteBlocked) return;
    await loadFootballTeamsCatalog();
    const pending = [];
    const consider = (team, tournament) => {
        const id = teamIdKey(team && team.id);
        const name = String(team.name || '');
        if (!isRealCatalogTeam(id, name)) return;
        const logo = String(team.logo || '');
        const existing = footballTeamsWritten.get(id);
        // Lig kataloğu zaten yazdıysa maç penceresindeki kupa/turnuva adı onun yerini almasın.
        const tour = existing ? String(existing.split('|')[2] || tournament || '') : String(tournament || '');
        const sig = `${name}|${logo}|${tour}`;
        if (existing === sig) return;
        pending.push({ id, name, logo, tournament: tour, sig });
    };
    for (const match of globalFootballCache.values()) {
        consider(match.homeTeam, match.tournament);
        consider(match.awayTeam, match.tournament);
    }
    for (const row of pending) {
        try {
            await withTimeout(firebaseApp.database().ref(`football_teams/${row.id}`).set({
                name: row.name,
                logo: row.logo,
                tournament: row.tournament,
                updatedAt: Date.now()
            }), 8000, 'football_teams yazma');
            footballTeamsWritten.set(row.id, row.sig);
        } catch (e) {
            console.error(`❌ [FAVORİ] football_teams/${row.id} yazılamadı:`, e.message);
            if (/permission|PERMISSION_DENIED/i.test(String(e.message || ''))) {
                footballTeamsWriteBlocked = true;
                break;
            }
        }
    }
    if (pending.length) console.log(`⭐ [FAVORİ] football_teams güncellendi: ${pending.length} takım`);
}

function catalogLeagueJobs() {
    const jobs = [];
    const seen = new Set();
    for (const [idRaw, tournament] of Object.entries(footballLeagues)) {
        const id = Number(idRaw);
        const national = NATIONAL_LEAGUES.has(id);
        const cup = [42, 73, 10216].includes(id);
        jobs.push({
            id,
            tournament,
            national,
            priority: national ? 80 : (cup ? 70 : 100)
        });
        seen.add(id);
    }
    for (const extra of CATALOG_LEAGUE_EXTRAS) {
        if (seen.has(extra.id)) continue;
        jobs.push(extra);
        seen.add(extra.id);
    }
    return jobs;
}

function catalogTeamLogo(id, rawName, national) {
    if (national) {
        const code = nationalTeamCodes[String(rawName || '').toLowerCase().trim()];
        if (code) return flagLogo(code);
    }
    return fotmobTeamLogo(id);
}

function normalizeCatalogTeamName(name) {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/ı/g, 'i')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function isPlaceholderTeamName(name) {
    const n = String(name || '').trim();
    if (!n) return true;
    if (/^(winner|loser|tbd|bye)\b/i.test(n)) return true;
    if (/\b(winner|loser)\b.+\d/i.test(n)) return true;
    if (/\b(tbd|kazanan[ıi]?|galib[i]?|ma[gğ]lup)\b/i.test(n)) return true;
    if (/\s(?:-|–|—|vs\.?)\s/i.test(n)) return true;
    return false;
}

function isPairingTeamName(name, knownNames) {
    const n = String(name || '').trim();
    if (!n.includes('/')) return false;
    const parts = n.split('/').map(p => normalizeCatalogTeamName(p)).filter(Boolean);
    if (parts.length < 2) return false;
    if (!knownNames || knownNames.size === 0) return false;
    return parts.every(part => knownNames.has(part));
}

function isRealCatalogTeam(id, name, knownNames) {
    const key = teamIdKey(id);
    if (!key) return false;
    const n = String(name || '').trim();
    if (!n) return false;
    if (YOUTH_RE.test(n) || WOMEN_RE.test(n)) return false;
    if (isPlaceholderTeamName(n)) return false;
    if (isPairingTeamName(n, knownNames)) return false;
    return true;
}

function collectTeamsFromLeaguePage(pageProps, knownNames) {
    const teams = new Map();
    const filtered = [];
    const add = (id, name) => {
        const key = teamIdKey(id);
        if (!key || !name) {
            if (name) filtered.push({ id: id || '', name: String(name) });
            return;
        }
        if (!isRealCatalogTeam(key, name, knownNames)) {
            filtered.push({ id: key, name: String(name) });
            return;
        }
        if (!teams.has(key)) teams.set(key, String(name));
    };
    const takeRows = (rows) => {
        if (!Array.isArray(rows)) return;
        for (const row of rows) add(row && row.id, row && row.name);
    };
    const takeTableBlock = (block) => {
        const data = block && block.data ? block.data : block;
        if (!data || typeof data !== 'object') return;
        const table = data.table;
        if (table && Array.isArray(table.all)) takeRows(table.all);
        if (Array.isArray(data.tables)) {
            for (const sub of data.tables) {
                const subTable = sub && sub.table;
                if (subTable && Array.isArray(subTable.all)) takeRows(subTable.all);
                else if (Array.isArray(subTable)) takeRows(subTable);
            }
        }
    };
    const table = pageProps && pageProps.table;
    if (Array.isArray(table)) table.forEach(takeTableBlock);
    else if (table) takeTableBlock(table);

    const matches = pageProps && pageProps.fixtures && pageProps.fixtures.allMatches;
    if (Array.isArray(matches)) {
        for (const match of matches) {
            add(match && match.home && match.home.id, match && match.home && match.home.name);
            add(match && match.away && match.away.id, match && match.away && match.away.name);
        }
    }
    return { teams, filtered };
}

async function fetchFotMobLeaguePage(leagueId) {
    if (Date.now() < fotmobBlockedUntil) return null;
    const res = await fetch(`https://www.fotmob.com/leagues/${leagueId}`, {
        signal: timeoutSignal(15000),
        headers: {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "tr-TR,tr;q=0.9"
        }
    });
    if (!res.ok) {
        if (res.status === 403 || res.status === 429) {
            fotmobBlockedUntil = Date.now() + 10 * MINUTE_MS;
            console.log("⛔ FotMob istekleri 10 dakika durduruldu.");
        }
        throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('__NEXT_DATA__ bulunamadı');
    const pageProps = JSON.parse(m[1])?.props?.pageProps;
    if (!pageProps) throw new Error('pageProps yok');
    return pageProps;
}

async function writeFootballTeamCatalogRow(id, name, logo, tournament, priority) {
    const sig = `${name}|${logo}|${tournament}`;
    const prevPriority = footballTeamCatalogPriority.get(id) || 0;
    if (footballTeamsWritten.get(id) === sig && prevPriority >= priority) return false;
    if (footballTeamsWritten.has(id) && prevPriority > priority) {
        const [oldName, oldLogo, oldTour] = String(footballTeamsWritten.get(id)).split('|');
        if (oldName === name && oldLogo === logo) return false;
        // Daha yüksek öncelikli turnuva adını koru, sadece ad/logo değiştiyse yaz.
        tournament = oldTour || tournament;
    }
    const nextSig = `${name}|${logo}|${tournament}`;
    if (footballTeamsWritten.get(id) === nextSig) {
        footballTeamCatalogPriority.set(id, Math.max(prevPriority, priority));
        return false;
    }
    if (footballTeamsWriteBlocked) return false;
    await withTimeout(firebaseApp.database().ref(`football_teams/${id}`).set({
        name,
        logo,
        tournament,
        updatedAt: Date.now()
    }), 8000, 'football_teams yazma');
    footballTeamsWritten.set(id, nextSig);
    footballTeamCatalogPriority.set(id, Math.max(prevPriority, priority));
    return true;
}

async function refreshFootballTeamsFromLeagues({ dryRun = false } = {}) {
    if (leagueCatalogRefreshRunning) return { count: 0, written: 0, failedWrites: 0, leagueErrors: 1 };
    leagueCatalogRefreshRunning = true;
    const jobs = catalogLeagueJobs();
    const collected = new Map(); // id -> { name, logo, tournament, priority }
    const knownCatalogNames = new Set();
    const filteredExamples = [];
    const pairingExamples = [];
    let filteredCount = 0;
    let leagueErrors = 0;
    try {
        if (firebaseApp) await loadFootballTeamsCatalog();
        console.log(`⭐ [FAVORİ] Lig takım listeleri çekiliyor (${jobs.length} lig, sırayla)`);
        for (let i = 0; i < jobs.length; i++) {
            const job = jobs[i];
            if (Date.now() < fotmobBlockedUntil) {
                console.log('⚠️ [FAVORİ] FotMob beklemede, lig kataloğu sonra yenilenecek');
                leagueErrors++;
                break;
            }
            if (i > 0) await new Promise(r => setTimeout(r, CATALOG_FETCH_GAP_MS));
            try {
                const page = await fetchFotMobLeaguePage(job.id);
                if (!page) throw new Error('lig sayfası alınamadı');
                const extracted = collectTeamsFromLeaguePage(page, knownCatalogNames);
                const teams = extracted.teams;
                for (const rawName of teams.values()) knownCatalogNames.add(normalizeCatalogTeamName(rawName));
                for (const row of extracted.filtered) {
                    filteredCount++;
                    if (filteredExamples.length < 8) filteredExamples.push(`${row.id} ${row.name}`);
                    if (String(row.name).includes('/') && pairingExamples.length < 6) pairingExamples.push(`${row.id} ${row.name}`);
                }
                console.log(`⭐ [FAVORİ] lig ${job.id} ${job.tournament}: ${teams.size} takım`);
                if (job.id === 71) {
                    const fener = teams.get('8695');
                    console.log(`⭐ [FAVORİ] Süper Lig Fenerbahçe 8695: ${fener ? fener : 'YOK'}`);
                }
                for (const [id, rawName] of teams.entries()) {
                    const prev = collected.get(id);
                    if (prev && prev.priority > job.priority) continue;
                    collected.set(id, {
                        name: translateTeam(rawName),
                        logo: catalogTeamLogo(id, rawName, job.national),
                        tournament: job.tournament,
                        priority: job.priority
                    });
                }
            } catch (e) {
                leagueErrors++;
                console.error(`❌ [FAVORİ] lig ${job.id} takım listesi alınamadı:`, e.message);
            }
        }

        // İkinci geçiş: eşleşme yer tutucuları, iki kulüp adı da katalogda varsa elenir.
        for (const [id, rawName] of Array.from(collected.entries()).map(([id, row]) => [id, row.name])) {
            if (!isRealCatalogTeam(id, rawName, knownCatalogNames)) {
                collected.delete(id);
                filteredCount++;
                if (filteredExamples.length < 8) filteredExamples.push(`${id} ${rawName}`);
            }
        }
        const fenerRows = [...collected.entries()].filter(([id, row]) => id === '8695' || /fenerbah/i.test(row.name));
        const galaRows = [...collected.entries()].filter(([id, row]) => /galatasaray/i.test(row.name));
        console.log(`⭐ [FAVORİ] süzülen yer tutucu: ${filteredCount}`);
        if (filteredExamples.length) console.log(`⭐ [FAVORİ] süzülen örnekler: ${filteredExamples.join(' | ')}`);
        if (pairingExamples.length) console.log(`⭐ [FAVORİ] süzülen eşleşmeler: ${pairingExamples.join(' | ')}`);
        console.log(`⭐ [FAVORİ] Fenerbahçe kayıtları: ${fenerRows.map(([id, row]) => `${id} ${row.name}`).join(' | ') || 'YOK'}`);
        console.log(`⭐ [FAVORİ] Galatasaray kayıtları: ${galaRows.map(([id, row]) => `${id} ${row.name}`).join(' | ') || 'YOK'}`);

        let deleted = 0;
        const deleteExamples = [];
        if (CATALOG_ONLY && firebaseApp && footballTeamsCatalogLoaded) {
            for (const [id, sig] of footballTeamsWritten.entries()) {
                const name = String(sig).split('|')[0] || '';
                if (isRealCatalogTeam(id, name, knownCatalogNames)) continue;
                deleted++;
                if (deleteExamples.length < 8) deleteExamples.push(`${id} ${name}`);
                if (!dryRun && !footballTeamsWriteBlocked) {
                    try {
                        await withTimeout(firebaseApp.database().ref(`football_teams/${id}`).remove(), 8000, 'football_teams silme');
                        footballTeamsWritten.delete(id);
                    } catch (e) {
                        console.error(`❌ [FAVORİ] football_teams/${id} silinemedi:`, e.message);
                    }
                }
            }
            console.log(`⭐ [FAVORİ] ${dryRun ? 'silinecek' : 'silinen'} geçersiz kayıt: ${deleted}${deleteExamples.length ? ' | ' + deleteExamples.join(' | ') : ''}`);
        } else if (CATALOG_ONLY && dryRun) {
            console.log('⭐ [FAVORİ] silinecek kayıt taraması atlandı: Firebase yok, yalnızca FotMob süzgeci çalıştı');
        }

        if (dryRun) {
            const fener = collected.get('8695');
            console.log(`⭐ [FAVORİ] kuru çalıştırma: ${collected.size} takım, Fenerbahçe=${fener ? `${fener.name} / ${fener.tournament}` : 'YOK'}`);
            return { count: collected.size, written: 0, failedWrites: 0, leagueErrors, deleted, fener: fener || null };
        }

        let written = 0;
        let failedWrites = 0;
        for (const [id, row] of collected.entries()) {
            try {
                if (await writeFootballTeamCatalogRow(id, row.name, row.logo, row.tournament, row.priority)) written++;
            } catch (e) {
                failedWrites++;
                console.error(`❌ [FAVORİ] football_teams/${id} yazılamadı:`, e.message);
                if (/permission|PERMISSION_DENIED/i.test(String(e.message || ''))) {
                    footballTeamsWriteBlocked = true;
                    break;
                }
            }
        }
        lastLeagueCatalogRefresh = Date.now();
        console.log(`⭐ [FAVORİ] lig kataloğu tamam: ${collected.size} takım, ${written} yazıldı`);
        return { count: collected.size, written, failedWrites, leagueErrors };
    } finally {
        leagueCatalogRefreshRunning = false;
    }
}

function scheduleFootballTeamsCatalogRefresh() {
    if (leagueCatalogRefreshRunning) return;
    if (lastLeagueCatalogRefresh && Date.now() - lastLeagueCatalogRefresh < CATALOG_REFRESH_MS) return;
    refreshFootballTeamsFromLeagues().catch(e => console.error('❌ [FAVORİ] lig kataloğu yenilenemedi:', e.message));
}

function followersForMatch(match) {
    const devices = new Map();
    const teamIds = [teamIdKey(match.homeTeam && match.homeTeam.id), teamIdKey(match.awayTeam && match.awayTeam.id)];
    for (const teamId of teamIds) {
        if (!teamId) continue;
        const group = teamFollowersByTeam[teamId] || {};
        for (const [deviceId, info] of Object.entries(group)) {
            if (!devices.has(deviceId)) devices.set(deviceId, info || {});
        }
    }
    return devices;
}

function followerTeamIdsWithFans(match) {
    const ids = [];
    for (const teamId of [teamIdKey(match.homeTeam && match.homeTeam.id), teamIdKey(match.awayTeam && match.awayTeam.id)]) {
        if (!teamId || ids.includes(teamId)) continue;
        const group = teamFollowersByTeam[teamId];
        if (group && Object.keys(group).length > 0) ids.push(teamId);
    }
    return ids;
}

function liveDispatchHasPendingRetry(rec) {
    if (!rec || typeof rec !== 'object') return false;
    const iosAttempts = rec.iosAttempts || {};
    const iosSent = rec.ios || {};
    for (const [key, attempts] of Object.entries(iosAttempts)) {
        if (!iosSent[key] && Number(attempts) > 0 && Number(attempts) < LIVE_START_MAX_ATTEMPTS) return true;
    }
    const androidAttempts = rec.androidAttempts || {};
    const androidSent = rec.android || {};
    for (const [topic, attempts] of Object.entries(androidAttempts)) {
        if (!androidSent[topic] && Number(attempts) > 0 && Number(attempts) < LIVE_START_MAX_ATTEMPTS) return true;
    }
    if (rec.forced && rec.forcedIosComplete !== true) return true;
    if (rec.forced && rec.forcedAndroidComplete !== true) return true;
    if (!rec.forced && rec.favorite === true && rec.favoriteAndroidComplete !== true) return true;
    return false;
}

async function cleanupLiveDispatches() {
    try {
        const v = (await firebaseApp.database().ref('live_dispatches').once('value')).val() || {};
        for (const [id, rec] of Object.entries(v)) {
            const t = rec && (rec.updatedAt || rec.createdAt);
            if (!t || Date.now() - t > LIVE_DISPATCH_TTL_MS) {
                await firebaseApp.database().ref(`live_dispatches/${id}`).remove();
            }
        }
    } catch (e) {}
}

async function dispatchLiveStart(match, { forced, followers }) {
    const matchId = match.id;
    const matchKey = String(matchId);
    if (liveDispatchLocks.has(matchKey)) return;
    liveDispatchLocks.add(matchKey);
    const db = firebaseApp.database();
    const ref = db.ref(`live_dispatches/${matchKey}`);

    try {
        const now = Date.now();
        await withTimeout(ref.transaction(current => {
            if (current && typeof current === 'object') {
                current.updatedAt = now;
                if (forced) current.forced = true;
                if (followers.size > 0) current.favorite = true;
                return current;
            }
            return {
                createdAt: now,
                updatedAt: now,
                forced: !!forced,
                favorite: followers.size > 0,
                ios: {},
                android: {},
                iosAttempts: {},
                androidAttempts: {},
                forcedIosComplete: !forced,
                forcedAndroidComplete: !forced,
                favoriteAndroidComplete: followers.size === 0
            };
        }), 8000, 'live_dispatches transaction');

        let rec = (await withTimeout(ref.once('value'), 8000, 'live_dispatches okuma')).val() || {};
        rec.ios = rec.ios || {};
        rec.android = rec.android || {};
        rec.iosAttempts = rec.iosAttempts || {};
        rec.androidAttempts = rec.androidAttempts || {};

        if (forced) {
            triggeredMatches.add(matchKey);
            await db.ref(`forced_matches/${matchId}`).set('sent'); // sunucu yeniden başlasa da tekrar gitmesin
        }

        if (SEND_IOS) {
            const globalSnap = await withTimeout(db.ref('global_push_tokens').once('value'), 15000, 'Global token okuma');
            const globalTokens = globalSnap.val() || {};
            const targets = new Map();
            const retryOnlyForced = !!(rec.forced && rec.forcedIosComplete);

            if (forced && !retryOnlyForced) {
                const perMatchSnap = await withTimeout(db.ref(`push_to_start_tokens/${matchId}`).once('value'), 8000, 'Push-to-start token okuma');
                for (const t of Object.keys(perMatchSnap.val() || {})) targets.set(t, null);
                for (const [deviceId, t] of Object.entries(globalTokens)) {
                    if (typeof t === 'string' && t.length > 0) targets.set(t, deviceId);
                }
            } else if (retryOnlyForced) {
                for (const [deviceId, t] of Object.entries(globalTokens)) {
                    if (typeof t !== 'string' || t.length === 0) continue;
                    const key = iosDispatchKey(deviceId, t);
                    const attempts = Number(rec.iosAttempts[key] || 0);
                    if (!rec.ios[key] && attempts > 0 && attempts < LIVE_START_MAX_ATTEMPTS) targets.set(t, deviceId);
                }
                for (const [key, attempts] of Object.entries(rec.iosAttempts)) {
                    if (!String(key).startsWith('token_')) continue;
                    if (rec.ios[key] || Number(attempts) <= 0 || Number(attempts) >= LIVE_START_MAX_ATTEMPTS) continue;
                    targets.set(String(key).slice('token_'.length), null);
                }
            }

            for (const [deviceId, info] of followers.entries()) {
                const platform = String((info && info.platform) || '').toLowerCase();
                if (platform === 'android') continue;
                const t = globalTokens[deviceId];
                if (typeof t === 'string' && t.length > 0) targets.set(t, deviceId);
            }

            if (TEST_ONLY_DEVICE_ID) {
                for (const [t, d] of targets) {
                    if (d !== TEST_ONLY_DEVICE_ID) targets.delete(t);
                }
            }

            for (const [token, deviceId] of Array.from(targets.entries())) {
                if (iosAlreadyDispatched(rec, deviceId, token)) {
                    targets.delete(token);
                    continue;
                }
                if (iosAttemptsFor(rec, deviceId, token) >= LIVE_START_MAX_ATTEMPTS) targets.delete(token);
            }

            if (targets.size > 0) {
                const result = await triggerPushToStart(matchId, { targets });
                const updates = { updatedAt: Date.now() };
                for (const key of result.sentKeys || []) updates[`ios/${key}`] = true;
                for (const key of result.failedKeys || []) {
                    updates[`iosAttempts/${key}`] = Number(rec.iosAttempts[key] || 0) + 1;
                }
                if (forced) updates.forcedIosComplete = true;
                await ref.update(updates);
            } else if (forced && !rec.forcedIosComplete) {
                await ref.update({ forcedIosComplete: true, updatedAt: Date.now() });
            }
        } else if (forced && !rec.forcedIosComplete) {
            await ref.update({ forcedIosComplete: true, updatedAt: Date.now() });
        }

        rec = (await withTimeout(ref.once('value'), 8000, 'live_dispatches okuma')).val() || rec;
        rec.android = rec.android || {};
        rec.androidAttempts = rec.androidAttempts || {};

        if (SEND_ANDROID) {
            const topics = [];
            const retryForcedAndroid = !!(rec.forced && rec.forcedAndroidComplete);
            if (ANDROID_TEST_ONLY) {
                if ((forced && !retryForcedAndroid) || followers.size > 0 || liveDispatchHasPendingRetry(rec)) topics.push('test_live');
            } else if (forced && !retryForcedAndroid) {
                topics.push('genel_duyurular');
            } else if (retryForcedAndroid) {
                const attempts = Number(rec.androidAttempts['genel_duyurular'] || 0);
                if (!rec.android['genel_duyurular'] && attempts > 0 && attempts < LIVE_START_MAX_ATTEMPTS) topics.push('genel_duyurular');
            } else {
                for (const teamId of followerTeamIdsWithFans(match)) topics.push(`team_${teamId}`);
            }

            const uniqueTopics = [...new Set(topics)];
            for (const topic of uniqueTopics) {
                if (rec.android[topic]) continue;
                if (Number(rec.androidAttempts[topic] || 0) >= LIVE_START_MAX_ATTEMPTS) continue;
                try {
                    await triggerAndroidLiveStart(matchId, topic);
                    await ref.update({ [`android/${topic}`]: true, updatedAt: Date.now() });
                    rec.android[topic] = true;
                } catch (e) {
                    const next = Number(rec.androidAttempts[topic] || 0) + 1;
                    await ref.update({ [`androidAttempts/${topic}`]: next, updatedAt: Date.now() });
                    rec.androidAttempts[topic] = next;
                    console.error(`❌ Android canlı kart hatası (${topic}):`, e.message);
                }
            }

            const androidUpdates = { updatedAt: Date.now() };
            if (forced) {
                androidUpdates.forcedAndroidComplete = true;
                if (followers.size > 0) androidUpdates.favoriteAndroidComplete = true;
            }
            if (!forced && followers.size > 0) {
                const needed = ANDROID_TEST_ONLY ? ['test_live'] : followerTeamIdsWithFans(match).map(id => `team_${id}`);
                androidUpdates.favoriteAndroidComplete = needed.every(topic => rec.android[topic] || Number(rec.androidAttempts[topic] || 0) >= LIVE_START_MAX_ATTEMPTS);
            }
            await ref.update(androidUpdates);
        } else if (forced && !rec.forcedAndroidComplete) {
            await ref.update({ forcedAndroidComplete: true, updatedAt: Date.now() });
        }
    } catch (e) {
        console.error(`❌ [FAVORİ] canlı başlangıç (${matchKey}):`, e.message);
    } finally {
        liveDispatchLocks.delete(matchKey);
    }
}

async function rememberForcedIosTargets(matchId) {
    const db = firebaseApp.database();
    const [perMatchSnap, globalSnap] = await Promise.all([
        withTimeout(db.ref(`push_to_start_tokens/${matchId}`).once('value'), 8000, 'Push-to-start token okuma'),
        withTimeout(db.ref('global_push_tokens').once('value'), 15000, 'Global token okuma')
    ]);
    const globalTokens = globalSnap.val() || {};
    const deviceByToken = deviceIdByPushToken(globalTokens);
    const targets = new Map();
    for (const t of Object.keys(perMatchSnap.val() || {})) targets.set(t, deviceByToken.get(t) || null);
    for (const [deviceId, t] of Object.entries(globalTokens)) {
        if (typeof t === 'string' && t.length > 0) targets.set(t, deviceId);
    }
    if (TEST_ONLY_DEVICE_ID) {
        for (const [t, d] of targets) {
            if (d !== TEST_ONLY_DEVICE_ID) targets.delete(t);
        }
    }
    const updates = { updatedAt: Date.now(), createdAt: Date.now(), forced: true };
    for (const [token, deviceId] of targets.entries()) {
        updates[`ios/${iosDispatchKey(deviceId, token)}`] = true;
    }
    await db.ref(`live_dispatches/${matchId}`).update(updates);
}

async function dispatchManualPushToStarts() {
    if (!SEND_IOS) return;
    const db = firebaseApp.database();
    const [tokenSnap, globalSnap, dispatchSnap] = await Promise.all([
        withTimeout(db.ref('push_to_start_tokens').once('value'), 15000, 'Push-to-start token listesi'),
        withTimeout(db.ref('global_push_tokens').once('value'), 15000, 'Global token okuma'),
        withTimeout(db.ref('live_dispatches').once('value'), 8000, 'live_dispatches okuma')
    ]);
    const byMatch = tokenSnap.val() || {};
    const globalTokens = globalSnap.val() || {};
    const deviceByToken = deviceIdByPushToken(globalTokens);
    const liveDispatches = dispatchSnap.val() || {};
    const now = Date.now();

    for (const [matchId, tokenMap] of Object.entries(byMatch)) {
        const match = getCachedMatch(matchId);
        if (!match || match.status === 'finished') continue;
        const startsSoon = match.status === 'inprogress' || (match.timestamp - now) <= 5 * MINUTE_MS;
        if (!startsSoon) continue;
        if (!tokenMap || typeof tokenMap !== 'object') continue;

        const matchKey = String(match.id);
        if (liveDispatchLocks.has(matchKey)) continue;
        liveDispatchLocks.add(matchKey);
        try {
            const ref = db.ref(`live_dispatches/${matchKey}`);
            await withTimeout(ref.transaction(current => {
                if (current && typeof current === 'object') {
                    current.updatedAt = Date.now();
                    current.manual = true;
                    return current;
                }
                return { createdAt: Date.now(), updatedAt: Date.now(), manual: true, ios: {}, iosAttempts: {} };
            }), 8000, 'live_dispatches transaction');

            let rec = (await withTimeout(ref.once('value'), 8000, 'live_dispatches okuma')).val() || liveDispatches[matchKey] || {};
            const targets = new Map();
            for (const token of Object.keys(tokenMap)) {
                if (!token) continue;
                const deviceId = deviceByToken.get(token) || null;
                // Test modunda cihaz kimliği çözülemeyen token'lar diğer kullanıcılara gitmesin diye atlanır.
                if (TEST_ONLY_DEVICE_ID && deviceId !== TEST_ONLY_DEVICE_ID) continue;
                if (iosAlreadyDispatched(rec, deviceId, token)) continue;
                if (iosAttemptsFor(rec, deviceId, token) >= LIVE_START_MAX_ATTEMPTS) continue;
                targets.set(token, deviceId);
            }
            if (targets.size === 0) continue;

            console.log(`🚀 [MANUEL-TAKIP] ${match.homeTeam.name} - ${match.awayTeam.name}: ${targets.size} token`);
            const result = await triggerPushToStart(match.id, { targets });
            const updates = { updatedAt: Date.now(), manual: true };
            for (const key of result.sentKeys || []) updates[`ios/${key}`] = true;
            for (const key of result.failedKeys || []) {
                const prev = Number((rec.iosAttempts && rec.iosAttempts[key]) || 0);
                updates[`iosAttempts/${key}`] = prev + 1;
            }
            await ref.update(updates);
        } catch (e) {
            console.error(`❌ [MANUEL-TAKIP] ${matchKey}:`, e.message);
        } finally {
            liveDispatchLocks.delete(matchKey);
        }
    }
}

async function runFavoriteAwareLiveDispatch() {
    startTeamFollowersListener();
    const db = firebaseApp.database();
    const [forcedSnapshot, dispatchSnapshot] = await Promise.all([
        withTimeout(db.ref('forced_matches').once('value'), 8000, 'forced_matches okuma'),
        withTimeout(db.ref('live_dispatches').once('value'), 8000, 'live_dispatches okuma')
    ]);
    const forcedMatches = forcedSnapshot.val() || {};
    const liveDispatches = dispatchSnapshot.val() || {};
    const now = Date.now();

    for (const [id, m] of globalFootballCache.entries()) {
        if (m.status === 'finished') continue;
        const startsSoon = m.status === 'inprogress' || (m.timestamp - now) <= 5 * MINUTE_MS;
        if (!startsSoon) continue;

        const matchKey = String(id);
        const rec = liveDispatches[matchKey] || null;
        const forcedNow = forcedMatches[matchKey] === true;
        const followers = followersForMatch(m);
        const pendingRetry = liveDispatchHasPendingRetry(rec);
        const newFavoriteFollowers = followers.size > 0 && (!rec || rec.favorite !== true || rec.favoriteAndroidComplete !== true || [...followers.keys()].some(deviceId => {
            const info = followers.get(deviceId) || {};
            if (String(info.platform || '').toLowerCase() === 'android') return false;
            return !(rec.ios && rec.ios[deviceId]);
        }));

        if (!forcedNow && !pendingRetry && !newFavoriteFollowers) continue;
        await dispatchLiveStart(m, { forced: forcedNow || !!(rec && rec.forced && pendingRetry), followers });
    }
}

// =========================================================================
// ⚽ FUTBOL GÜNCELLEME
// =========================================================================
async function updateFootball(targetDates = [getTRDate(0)], isQuickScan = false) {
    console.log(`⚽ Futbol (FotMob): (Mod: ${isQuickScan ? '🚀 HIZLI' : '🐢 DETAYLI'}) Tarihler: ${targetDates.join(', ')}`);

    const validDates = [getTRDate(-2), getTRDate(-1), getTRDate(0), getTRDate(1), getTRDate(2), getTRDate(3)];

    for (const [id, state] of previousMatchStates.entries()) {
        if (state.date && !validDates.includes(state.date) && state.status !== 'inprogress') previousMatchStates.delete(id);
    }

    let anySuccess = false;

    for (const date of targetDates) {
        const events = await fetchFotMobMatches(date);
        if (events === null) continue; // istek başarısız: eski veriyi koru
        anySuccess = true;

        // Bu tarihin eski kayıtlarını temizle (iptal/ertelenen veya listeden düşen maçlar kalmasın)
        for (const oldId of dateIndex.get(date) || []) globalFootballCache.delete(oldId);
        const idSet = new Set();
        dateIndex.set(date, idSet);

        for (const e of events) {
            const hNameRaw = e.home.name;
            const aNameRaw = e.away.name;
            const hName = translateTeam(hNameRaw);
            const aName = translateTeam(aNameRaw);
            const st = e.st;
            const isLive = st.status === 'inprogress';
            const isFinished = st.status === 'finished';

            const fallbackBroadcaster = getFootBroadcaster(e.leagueId, hNameRaw, aNameRaw, e.leagueName);
            const bc = getBroadcasterWithFallback("futbol", e.date, e.time, hName, aName, fallbackBroadcaster);

            const finalHomeScore = (isLive || isFinished) ? String(e.hScoreRaw ?? "0") : "-";
            const finalAwayScore = (isLive || isFinished) ? String(e.aScoreRaw ?? "0") : "-";

            // Logolar: FotMob ID'leri Sofascore ID'lerinden farklı olduğu için FotMob CDN kullanılır.
            let homeLogoUrl = fotmobTeamLogo(e.home.id);
            let awayLogoUrl = fotmobTeamLogo(e.away.id);

            // Milli maçlarda repodaki bayraklar (tennis/logos/<kod>.png)
            const isNationalLeague = !!(e.rule && e.rule.national) || NATIONAL_LEAGUES.has(e.leagueId) || String(e.ccode).toUpperCase() === 'INT';
            if (isNationalLeague) {
                const hCode = nationalTeamCodes[hNameRaw.toLowerCase().trim()];
                const aCode = nationalTeamCodes[aNameRaw.toLowerCase().trim()];
                if (hCode) homeLogoUrl = flagLogo(hCode);
                if (aCode) awayLogoUrl = flagLogo(aCode);
            }

            
            
            globalFootballCache.set(e.id, {
                id: e.id,
                isElite: ELITE_FOOT_IDS.has(e.leagueId) || !!(e.rule && e.rule.elite),
                status: st.status,
                statusCode: st.code,
                liveMinute: isLive ? st.label : "",
                fixedDate: e.date,
                fixedTime: e.time,
                timestamp: e.startMs,
                broadcaster: bc.kanal,
                homeTeam: { name: hName, logo: homeLogoUrl, id: e.home.id },
                awayTeam: { name: aName, logo: awayLogoUrl, id: e.away.id },
                homeNameRaw: hNameRaw,
                awayNameRaw: aNameRaw,
                tournamentLogo: fotmobLeagueLogo(turkeyLeagueLogoId(e.leagueName, e.ccode) || (e.rule && e.rule.logoId) || e.leagueId),
                homeScore: finalHomeScore,
                awayScore: finalAwayScore,
                setScores: [],
                tournament: turkeyLeagueName(e.leagueName, e.ccode) || (e.rule && e.rule.tr) || footballLeagues[e.leagueId] || e.leagueName,
                timeObj: Object.assign({ currentMinute: st.min }, st.inj1 ? { injuryTime1: st.inj1 } : {}, st.inj2 ? { injuryTime2: st.inj2 } : {})
            });
            if (e.actualStartMs) actualStartById.set(e.id, e.actualStartMs);
            idSet.add(e.id);
        }
    }

    if (!anySuccess) {
        const stillLive = Array.from(globalFootballCache.values()).some(m => m.status === 'inprogress');
        return {
            hasLiveMatch: stillLive || sportUpdateStatus.hasLiveMatch,
            nextMatchTimestamp: sportUpdateStatus.nextMatchTime,
            hasAnyMatches: globalFootballCache.size > 0
        };
    }

    for (const [id, match] of globalFootballCache.entries()) {
        if (!validDates.includes(match.fixedDate)) globalFootballCache.delete(id);
    }

    const matches = Array.from(globalFootballCache.values()).sort((a, b) => a.timestamp - b.timestamp);

    await upsertFootballTeamsFromCache().catch(e => console.error("❌ football_teams güncellemesi atlandı:", e.message));
    await ensureChannelsForActiveMatches(matches).catch(() => {});
    try {
        await withTimeout(checkAndSendNotifications(matches), 60000, 'Bildirim kontrolü');
    } catch (e) {
        console.error("❌ Bildirim kontrolü atlandı:", e.message);
    }
    await uploadToFirebase({ success: true, lastUpdate: new Date().toLocaleTimeString('tr-TR'), matches });

    const hasLiveMatch = matches.some(m => m.status === 'inprogress');
    const nextMatchTimestamp = findNextMatchTime(globalFootballCache);

    try {
        if (FAVORITE_TEAM_DISPATCH) {
            await runFavoriteAwareLiveDispatch();
            await dispatchManualPushToStarts();
        } else {
        const forcedSnapshot = await withTimeout(firebaseApp.database().ref('forced_matches').once('value'), 8000, 'forced_matches okuma');
        const forcedMatches = forcedSnapshot.val() || {};
       
        
        const now = Date.now();
for (const [id, m] of globalFootballCache.entries()) {
    if (forcedMatches[String(id)] !== true) continue;      // 'sent' olanlar tekrar gitmez
    if (triggeredMatches.has(String(id)) || m.status === 'finished') continue;

    // Sadece maça ~2 dk kala (veya maç zaten canlıysa) başlat
    const startsSoon = m.status === 'inprogress' || (m.timestamp - now) <= 5 * MINUTE_MS;
  
    if (!startsSoon) continue;

    triggeredMatches.add(String(id));
    await firebaseApp.database().ref(`forced_matches/${id}`).set('sent'); // sunucu yeniden başlasa da tekrar gitmesin
      if (SEND_IOS) {
        await rememberForcedIosTargets(id).catch(e => console.error("❌ Zorunlu iOS kayıt hatası:", e.message));
        triggerPushToStart(id).catch(e => console.error("❌ Push-to-start hatası:", e.message));
      }
    if (SEND_ANDROID) triggerAndroidLiveStart(id).catch(e => console.error("❌ Android canlı kart hatası:", e.message));
}
        }
        await dispatchManualPushToStarts();
    } catch (e) {
        console.error("❌ Zorunlu maç kontrolü atlandı:", e.message);
    }

    return { hasLiveMatch, nextMatchTimestamp, hasAnyMatches: matches.length > 0 };
}

// =========================================================================
// 🆕 ANA DÖNGÜ: dakikada 1 sorgu, dakika sınırına hizalı
// =========================================================================
// Sorgu, canlı maçın dakika sınırından hemen sonra (PHASE) atılır. Önceki sorgu kaç sn sürerse sürsün,
// bir sonraki sorgu hep aynı saniyeye denk gelir: kayma yok, dakika atlama/tekrar yok.
const LIVE_SCAN_PHASE_MS = 5000;

function computeNextLiveScanAt(scanStart) {
    const liveStarts = Array.from(globalFootballCache.values())
        .filter(m => m.status === 'inprogress')
        .map(m => actualStartById.get(m.id) || m.timestamp);
    if (liveStarts.length === 0) return scanStart + MINUTE_MS;

    const ref = Math.min(...liveStarts);
    let next = scanStart + 30000; // en erken 30 sn sonra
    const offset = (((next - ref) % MINUTE_MS) + MINUTE_MS) % MINUTE_MS;
    next += (LIVE_SCAN_PHASE_MS - offset + MINUTE_MS) % MINUTE_MS;
    return next; // scanStart + 30..90 sn (normalde tam 60 sn)
}

async function main() {
    loadState();
    
    console.log("============================================================");
    console.log("🟢 [FUTBOL - FOTMOB] BAĞIMSIZ SERVİS BAŞLADI");
    console.log(`⭐ [FAVORİ] Takım dispatch: ${FAVORITE_TEAM_DISPATCH ? 'AÇIK' : 'KAPALI'} (FAVORITE_TEAM_DISPATCH)`);
    console.log("============================================================");
    if (FAVORITE_TEAM_DISPATCH) startTeamFollowersListener();
    scheduleFootballTeamsCatalogRefresh();

    let lastPeriodicUpdate = 0;
    let lastBroadcastersString = "";
    let expectedWake = 0;
    let nextLiveScanAt = 0;

    const applyResult = (result) => {
        sportUpdateStatus.hasLiveMatch = result.hasLiveMatch;
        sportUpdateStatus.nextMatchTime = result.nextMatchTimestamp;
    };

    while (true) {
        try {
            const now = Date.now();
            if (expectedWake && now - expectedWake > 30000) {
                console.log(`⚠️ Döngü ${Math.round((now - expectedWake) / 1000)} sn geç uyandı: cihaz uykuya geçmiş olabilir (Doze / pil kısıtı / Wi-Fi).`);
            }

            await loadExternalBroadcasters();
            scheduleFootballTeamsCatalogRefresh();

            const currentBroadcastersString = JSON.stringify(externalBroadcasters);
            let forceUpdateDueToBroadcasters = false;
            if (lastBroadcastersString !== "" && currentBroadcastersString !== lastBroadcastersString) {
                console.log("📺 [YAYINCI] Yeni yayıncı bilgileri tespit edildi! Firebase anında güncelleniyor...");
                forceUpdateDueToBroadcasters = true;
            }
            lastBroadcastersString = currentBroadcastersString;

            const ist = getIstanbulNow();
            const msSinceMidnight = (ist.getHours() * 3600000) + (ist.getMinutes() * 60000) + (ist.getSeconds() * 1000);
            const startOfDay = now - msSinceMidnight;

            const TARGET_TIMES = [10 * 60 * 1000, 12 * 60 * 60 * 1000]; // 00:10 ve 12:00
            let activeTarget = startOfDay - (5 * 60 + 50) * 60 * 1000;
            for (let i = TARGET_TIMES.length - 1; i >= 0; i--) {
                if (msSinceMidnight >= TARGET_TIMES[i]) { activeTarget = startOfDay + TARGET_TIMES[i]; break; }
            }

            // 🐢 Detaylı tarama: -1 .. +2 gün
            if (lastPeriodicUpdate < activeTarget || forceUpdateDueToBroadcasters) {
               console.log("\n🔄 [SORGU] Detaylı 4 günlük tarama başlıyor");
                const days4 = [getTRDate(-1), getTRDate(0), getTRDate(1), getTRDate(2)];
                const result = await withTimeout(updateFootball(days4, false), 150000, 'Detaylı tarama');
                applyResult(result);
                if (!forceUpdateDueToBroadcasters) lastPeriodicUpdate = now;
            }

            // 🚀 Hızlı tarama: sadece bugün (gece 00-04 arası dünü de ekle)
            const currentHour = getIstanbulNow().getHours();
            let quickScanDates = [getTRDate(0)];
            if (currentHour >= 0 && currentHour <= 4) quickScanDates = [getTRDate(-1), getTRDate(0)];

            const isUpcoming = () => sportUpdateStatus.nextMatchTime && Date.now() >= (sportUpdateStatus.nextMatchTime - MINUTE_MS * 6);

            if ((sportUpdateStatus.hasLiveMatch || isUpcoming()) && Date.now() >= nextLiveScanAt - 1500) {
                console.log(sportUpdateStatus.hasLiveMatch ? "\n⚽ [SORGU] Canlı maç var, sorgu atılıyor" : "\n⏰ [SORGU] Yaklaşan maç, sorgu atılıyor");
                 const scanStart = Date.now();
                const result = await withTimeout(updateFootball(quickScanDates, true), 90000, 'Hızlı tarama');
                sportUpdateStatus.lastQuickUpdate = scanStart;
                applyResult(result);
                nextLiveScanAt = computeNextLiveScanAt(scanStart);
            }

            let sleepTime;
            if (sportUpdateStatus.hasLiveMatch || isUpcoming()) {
                sleepTime = Math.max(1000, nextLiveScanAt - Date.now());
                console.log(`\n⚡ [FUTBOL] Aktif maç var. Sonraki sorgu ${Math.round(sleepTime / 1000)} sn sonra (dakika sınırına hizalı).`);
            } else if (sportUpdateStatus.nextMatchTime && Date.now() >= sportUpdateStatus.nextMatchTime - MINUTE_MS * 12) {
               sleepTime = Math.min(30000, Math.max(1000, sportUpdateStatus.nextMatchTime - MINUTE_MS * 6 - Date.now()));
                console.log(`\n⏳ [FUTBOL] Maça az kaldı, ${Math.round(sleepTime / 1000)} sn sonra tekrar bakılacak.`);
            } else {
                sleepTime = 10 * MINUTE_MS;
                console.log("\n💤 [FUTBOL] Şu an hareket yok. 10 dakika derin uyku...");
            }

            expectedWake = Date.now() + sleepTime;
            await new Promise(r => setTimeout(r, sleepTime));
            console.log("⏰ [UYANDI] Döngü devam ediyor");

        } catch (e) {
            console.error("🚨 Hata:", e.message);
            expectedWake = Date.now() + MINUTE_MS;
            await new Promise(r => setTimeout(r, MINUTE_MS));
        }
    }
}


// ===== MAÇ DETAYI (kullanıcı maça tıklayınca) =====
const detailLastFetch = new Map();

/*async function fetchMatchDetailsRaw(matchId) {
    const res = await fetch(`https://www.fotmob.com/match/${matchId}`, {
        signal: timeoutSignal(10000),
        headers: {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "tr-TR,tr;q=0.9"
        }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('__NEXT_DATA__ bulunamadı');
    const pageProps = JSON.parse(m[1])?.props?.pageProps;
    if (!pageProps) throw new Error('pageProps yok');
    return pageProps;
}*/


async function fetchMatchDetailsRaw(matchId) {
    const bust = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const res = await fetch(`https://www.fotmob.com/match/${matchId}?nocache=${bust}`, {
        signal: timeoutSignal(10000),
        headers: {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "tr-TR,tr;q=0.9",
            "Cache-Control": "no-cache, no-store, max-age=0",
            "Pragma": "no-cache"
        }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const age = res.headers.get('age');
    if (age && parseInt(age, 10) > 60) console.log(`🕰️ [DETAY] ${matchId} sayfa cache'ten geldi, age=${age} sn`);
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('__NEXT_DATA__ bulunamadı');
    const pageProps = JSON.parse(m[1])?.props?.pageProps;
    if (!pageProps) throw new Error('pageProps yok');
    return pageProps;
}

const fmInt = (v) => { const n = parseInt(v, 10); return isNaN(n) ? null : n; };

// Starters sırası formasyona göre: kaleci, sonra her sıra soldan sağa
function orderStarters(starters, formation) {
    const counts = String(formation || '').split('-').map(Number).filter(n => n > 0);
    const total = 1 + counts.reduce((a, b) => a + b, 0);
    if (starters.length !== total || !starters.every(p => p.verticalLayout)) return starters;
    const sorted = starters.slice().sort((a, b) => a.verticalLayout.y - b.verticalLayout.y);
    const out = [sorted[0]];
    let idx = 1;
    for (const c of counts) {
        const row = sorted.slice(idx, idx + c).sort((a, b) => a.verticalLayout.x - b.verticalLayout.x);
        out.push(...row);
        idx += c;
    }
    return out;
}

function convertDetail(pp) {
    const content = pp.content || {};
    const header = pp.header || {};
    const teams = header.teams || [];
    const st = header.status || {};
    const halfs = st.halfs || {};
    const type = st.finished ? 'finished' : (st.started ? 'inprogress' : 'notstarted');

    // Canlı dakika
    let liveLabel = '', currentMinute = 0;
    if (type === 'inprogress') {
        const now = Date.now();
        const min = (from, base) => base + Math.max(0, Math.floor((now - from) / 60000));
        const e2 = parseGameStart(halfs.secondExtraHalfStarted);
        const e1 = parseGameStart(halfs.firstExtraHalfStarted);
        const sh = parseGameStart(halfs.secondHalfStarted);
        const fh = parseGameStart(halfs.firstHalfStarted);
        if (e2) { currentMinute = min(e2, 106); liveLabel = `${currentMinute}'`; }
        else if (e1) { currentMinute = min(e1, 91); liveLabel = `${currentMinute}'`; }
        else if (sh) { currentMinute = min(sh, 46); liveLabel = currentMinute > 90 ? "90+'" : `${currentMinute}'`; }
        else if (halfs.firstHalfEnded) { currentMinute = 45; liveLabel = 'İY'; }
        else if (fh) { currentMinute = min(fh, 1); liveLabel = currentMinute > 45 ? "45+'" : `${currentMinute}'`; }
        else { liveLabel = 'Canlı'; }
    }

    const event = {
        homeTeam: { name: teams[0]?.name || '', id: teams[0]?.id || 0 },
        awayTeam: { name: teams[1]?.name || '', id: teams[1]?.id || 0 },
        homeScore: { current: teams[0]?.score ?? 0 },
        awayScore: { current: teams[1]?.score ?? 0 },
        status: { type },
        time: { currentMinute },
        liveLabel
    };

    // Kadrolar
    const lu = content.lineup || {};
    const subInIds = new Set();
    for (const key of ['homeTeam', 'awayTeam']) {
        for (const p of [...(lu[key]?.starters || []), ...(lu[key]?.subs || [])]) {
            const evs = p.performance?.substitutionEvents || [];
            if (evs.some(x => x.type === 'subIn')) subInIds.add(fmInt(p.id));
        }
    }

    const convPlayer = (p, sub) => {
        const r = p.performance?.rating;
        const rating = typeof r === 'number' ? r : (parseFloat(r) || null);
        return {
            player: { id: fmInt(p.id), name: p.name || '' },
            shirtNumber: fmInt(p.shirtNumber) || 0,
            substitute: sub,
            statistics: { rating }
        };
    };

    const convTeam = (t) => {
        if (!t) return null;
        const starters = orderStarters(t.starters || [], t.formation);
        return {
            players: [...starters.map(p => convPlayer(p, false)), ...(t.subs || []).map(p => convPlayer(p, true))],
            formation: t.formation || null,
            coach: t.coach ? { id: fmInt(t.coach.id), name: t.coach.name || '' } : null
        };
    };

    const hasLineup = (lu.homeTeam?.starters || []).length > 0 || (lu.awayTeam?.starters || []).length > 0;
    const lineups = hasLineup ? { confirmed: true, home: convTeam(lu.homeTeam), away: convTeam(lu.awayTeam) } : null;

    // Olaylar
    const rawEvents = content.matchFacts?.events?.events || [];
    const incidents = [];
    for (const e of rawEvents) {
        const t = String(e.type || '');
        const time = e.time ?? null;
        const base = { id: e.eventId ?? null, time, isHome: e.isHome ?? null };
        const player = e.player?.id ? { id: fmInt(e.player.id), name: e.player.name || e.nameStr || '' } : null;

        if (t === 'Goal') {
            if (e.isPenaltyShootoutEvent) continue;
            let p = player;
            if (p && e.ownGoal) p = { ...p, name: p.name + ' (K.K.)' };
            incidents.push({ ...base, incidentType: 'goal', player: p, homeScore: e.newScore?.[0] ?? null, awayScore: e.newScore?.[1] ?? null });
        } else if (t === 'Card') {
            if (e.cardDescription?.localizedKey === 'coach') continue; // teknik direktör kartı
            const cls = String(e.card || '').toLowerCase().includes('red') ? 'red' : 'yellow';
            incidents.push({ ...base, incidentType: 'card', incidentClass: cls, player });
        } else if (t === 'Substitution') {
            const sw = e.swap || [];
            if (sw.length < 2) continue;
            // Giren/çıkan sırası kadrodaki subIn bilgisine göre belirlenir
            let pin = sw[0], pout = sw[1];
            if (subInIds.has(fmInt(sw[1].id)) && !subInIds.has(fmInt(sw[0].id))) { pin = sw[1]; pout = sw[0]; }
            incidents.push({
                ...base, incidentType: 'substitution',
                playerIn: { id: fmInt(pin.id), name: pin.name },
                playerOut: { id: fmInt(pout.id), name: pout.name }
            });
        } else if (t === 'Half') {
            const s = e.halfStrShort;
            if (s === 'HT') incidents.push({ id: null, time: 45, incidentType: 'period', text: 'HT' });
            else if (s === 'FT') incidents.push({ id: null, time: 90, incidentType: 'period', text: 'FT' });
        }
    }
    incidents.sort((a, b) => (b.time || 0) - (a.time || 0));

    return { updatedAt: Date.now(), event, incidents, lineups };
}


// Başlığı (skor/durum/dakika) ana ekranı besleyen canlı cache'ten ez: iki ekran asla farklı görünmez
function overlayLiveHeader(out, matchId) {
    const c = globalFootballCache.get(Number(matchId));
    if (!c) return;
    if (c.status === 'inprogress' || c.status === 'finished') {
        out.event.homeScore.current = parseInt(c.homeScore) || 0;
        out.event.awayScore.current = parseInt(c.awayScore) || 0;
        out.event.status.type = c.status;
        out.event.liveLabel = c.status === 'inprogress' ? c.liveMinute : '';
        out.event.time.currentMinute = c.timeObj?.currentMinute || 0;
    }
}

// Sayfadaki gol sayısı canlı skor toplamından azsa olay listesi bayattır
function isDetailStale(out, matchId) {
    const c = globalFootballCache.get(Number(matchId));
    if (!c || (c.status !== 'inprogress' && c.status !== 'finished')) return false;
    const liveTotal = (parseInt(c.homeScore) || 0) + (parseInt(c.awayScore) || 0);
    const goalCount = out.incidents.filter(i => i.incidentType === 'goal').length;
    return goalCount < liveTotal;
}

async function buildFreshDetail(matchId) {
    let out = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 4000));
        out = convertDetail(await fetchMatchDetailsRaw(matchId));
        const c = globalFootballCache.get(Number(matchId));
        const goalCount = out.incidents.filter(i => i.incidentType === 'goal').length;
        console.log(`🔬 [DETAY-TEST] ${matchId} | sayfa: ${out.event.homeScore.current}-${out.event.awayScore.current}, ${goalCount} gol | canlı cache: ${c?.homeScore}-${c?.awayScore}`);
        if (!isDetailStale(out, matchId)) break;
    }
    overlayLiveHeader(out, matchId);
    out.stale = isDetailStale(out, matchId);
    return out;
}

async function handleDetailRequest(snap) {
    const matchId = snap.key;
    const reqRef = snap.ref;
    const resRef = firebaseApp.database().ref(`match_details/${matchId}`);
    const myToken = String(snap.val());

    // İşlem sürerken yeni istek (yeni token) gelmiş olabilir: yanıta en yeni token yazılır
    const latestToken = async () => {
        try { const v = (await reqRef.once('value')).val(); return v ? String(v) : myToken; }
        catch (e) { return myToken; }
    };

    try {
        if (Date.now() - (detailLastFetch.get(matchId) || 0) < 5000) {
            await resRef.child('token').set(await latestToken());
        } else {
            detailLastFetch.set(matchId, Date.now());
            const out = await buildFreshDetail(matchId);
            out.token = await latestToken();
            await resRef.set(JSON.parse(JSON.stringify(out)));
            console.log(`📤 [DETAY] ${matchId} yazıldı (${out.incidents.length} olay, stale=${out.stale})`);
        }
    } catch (e) {
        console.log(`❌ [DETAY] ${matchId}: ${e.message}`);
        try {
            const c = globalFootballCache.get(Number(matchId));
            if (c) {
                const old = (await resRef.once('value')).val() || {};
                const fresh = {
                    updatedAt: Date.now(),
                    event: {
                        homeTeam: { name: c.homeNameRaw, id: c.homeTeam.id },
                        awayTeam: { name: c.awayNameRaw, id: c.awayTeam.id },
                        homeScore: { current: parseInt(c.homeScore) || 0 },
                        awayScore: { current: parseInt(c.awayScore) || 0 },
                        status: { type: c.status },
                        time: { currentMinute: c.timeObj?.currentMinute || 0 },
                        liveLabel: c.status === 'inprogress' ? c.liveMinute : ''
                    },
                    incidents: old.incidents || [],
                    lineups: old.lineups || null,
                    stale: true,
                    token: await latestToken()
                };
                await resRef.set(JSON.parse(JSON.stringify(fresh)));
            }
        } catch (e2) {}
    } finally {
        // Arada yeni istek geldiyse (token değiştiyse) silme
        try {
            const cur = (await reqRef.once('value')).val();
            if (cur !== null && String(cur) === myToken) await reqRef.remove();
        } catch (e) {}
    }
}

if (!CATALOG_ONESHOT) {
firebaseApp.database().ref('detail_requests').on('child_added', handleDetailRequest);
firebaseApp.database().ref('detail_requests').on('child_changed', handleDetailRequest);

// 6 saatten eski detay kayıtlarını temizle
setInterval(async () => {
    try {
        const v = (await firebaseApp.database().ref('match_details').once('value')).val() || {};
        for (const [id, d] of Object.entries(v)) {
            if (!d || !d.updatedAt || Date.now() - d.updatedAt > 6 * 3600 * 1000) {
                await firebaseApp.database().ref(`match_details/${id}`).remove();
            }
        }
    } catch (e) {}
}, 30 * 60 * 1000);
setInterval(() => { cleanupLiveDispatches().catch(() => {}); }, 30 * 60 * 1000);
}
// ===== /MAÇ DETAYI =====
async function shutdownCatalogOneshot() {
    if (firebaseApp) {
        try { await firebaseApp.delete(); } catch (e) {}
    }
}

if (CATALOG_ONESHOT) {
    console.log(`⭐ [FAVORİ] Tek seferlik katalog modu (yazma=${CATALOG_DRY_RUN ? 'kapalı' : 'açık'})`);
    refreshFootballTeamsFromLeagues({ dryRun: CATALOG_DRY_RUN })
        .then(async (result) => {
            const count = result && result.count || 0;
            const failedWrites = result && result.failedWrites || 0;
            const leagueErrors = result && result.leagueErrors || 0;
            const ok = count > 0 && failedWrites === 0 && leagueErrors === 0 && !footballTeamsWriteBlocked;
            console.log(`⭐ [FAVORİ] katalog özeti: ${count} takım, yazılan=${result && result.written || 0}, lig hatası=${leagueErrors}, yazma hatası=${failedWrites}`);
            await shutdownCatalogOneshot();
            process.exit(ok ? 0 : 1);
        })
        .catch(async (e) => {
            console.error('❌ [FAVORİ] katalog modu başarısız:', e.message);
            await shutdownCatalogOneshot();
            process.exit(1);
        });
} else {
    main();
}
