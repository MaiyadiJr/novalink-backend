const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const axios = require('axios');
const https = require('https');
const store = require('./storage');

// Load environment variables for local testing (Render injects these automatically)
try { require('dotenv').config(); } catch (e) {}

const app = express();

// Parse raw body for Paystack signature verification
app.use(express.json({
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ extended: true }));

app.use(cors());
app.use(express.static('public'));

// Configuration Settings from Environment Variables
const CONFIG = {
    PORT: process.env.PORT || 3000,
    PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY || '',
    MIKROTIK_HOST: process.env.MIKROTIK_HOST || 'hmp0bd9vwcq.sn.mynetname.net',
    MIKROTIK_PORT: process.env.MIKROTIK_PORT || 443,
    MIKROTIK_USER: process.env.MIKROTIK_USER || 'admin',
    MIKROTIK_PASS: process.env.MIKROTIK_PASS || 'Nova@1234',
    ADMIN_PIN: process.env.ADMIN_PIN || '5678'
};

const mikrotikProtocol = CONFIG.MIKROTIK_PORT == 80 ? 'http' : 'https';

// Axios client to communicate with MikroTik REST API (if direct IP available)
const mikrotikClient = axios.create({
    baseURL: `${mikrotikProtocol}://${CONFIG.MIKROTIK_HOST}:${CONFIG.MIKROTIK_PORT}/rest`,
    auth: {
        username: CONFIG.MIKROTIK_USER,
        password: CONFIG.MIKROTIK_PASS
    },
    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
    timeout: 5000
});

// In-Memory store for generated vouchers waiting for frontend polling
const voucherStore = new Map();

// Per-router pull sync queues so multiple routers / areas each receive all active vouchers and commands
const routerQueues = new Map();

// Router Heartbeat Cache (CGNAT Bypass)
let latestRouterActiveUsers = [];
let lastRouterHeartbeat = 0;

// MikroTik Profile Map to ensure exact match with RouterOS profiles
const PROFILE_MAP = {
    '1-Hour': '1-Hour-3Mbps',
    '1-Hour-3Mbps': '1-Hour-3Mbps',
    '1-Hour-2Mbps': '1-Hour-3Mbps',
    '24-Hours': '24-Hours-5Mbps',
    '24-Hours-5Mbps': '24-Hours-5Mbps',
    '7-Days': '7-Days-5Mbps',
    '7-Days-5Mbps': '7-Days-5Mbps',
    '1-Month': '1-Month-5Mbps',
    '1-Month-5Mbps': '1-Month-5Mbps',
    'Free-Test-Pass': 'Free-Test-Pass',
    'default': 'default'
};

// Enforced Uptime Limits in MikroTik syntax (null = unlimited until disabled by admin)
const LIMIT_UPTIME_MAP = {
    '1-Hour': '1h',
    '1-Hour-3Mbps': '1h',
    '1-Hour-2Mbps': '1h',
    '24-Hours': '1d',
    '24-Hours-5Mbps': '1d',
    '7-Days': '7d',
    '7-Days-5Mbps': '7d',
    '1-Month': '30d',
    '1-Month-5Mbps': '30d',
    'Free-Test-Pass': null
};

function resolveLimitUptime(profile) {
    const plan = store.getPlanById(profile);
    if (plan && (plan.isFree || profile === 'Free-Test-Pass')) return null;
    if (Object.prototype.hasOwnProperty.call(LIMIT_UPTIME_MAP, profile)) {
        const defaultLimit = LIMIT_UPTIME_MAP[profile];
        if (!plan || !plan.durationHours) return defaultLimit;
        const hrs = Math.round(Number(plan.durationHours));
        const expectedDefaultHours = { '1h': 1, '1d': 24, '7d': 168, '30d': 720 }[defaultLimit];
        if (expectedDefaultHours && hrs === expectedDefaultHours) return defaultLimit;
        if (hrs > 0) return `${hrs}h`;
        return defaultLimit;
    }
    if (plan && Number(plan.durationHours) > 0) {
        return `${Math.round(Number(plan.durationHours))}h`;
    }
    return '1h';
}

function getRouterQueue(routerId = 'main') {
    const id = String(routerId || 'main').trim() || 'main';
    if (!routerQueues.has(id)) {
        const now = Date.now();
        const activeVouchers = store.getVouchers({ status: 'active' })
            .filter(v => !v.expires_at || new Date(v.expires_at).getTime() > now)
            .map(v => {
                const targetProfile = PROFILE_MAP[v.profile] || v.profile || '1-Hour-3Mbps';
                return {
                    code: v.code,
                    profile: targetProfile,
                    limitUptime: resolveLimitUptime(targetProfile),
                    reference: v.reference || 'ACTIVE_SYNC'
                };
            });
        routerQueues.set(id, {
            users: activeVouchers,
            commands: [],
            roamingConfigured: false,
            lastSync: 0
        });
    }
    return routerQueues.get(id);
}

// Initialize default router queue immediately
getRouterQueue('main');

function queueUserForRouter(code, profile, reference) {
    const targetProfile = PROFILE_MAP[profile] || profile || '1-Hour-3Mbps';
    const limitUptime = resolveLimitUptime(targetProfile);
    const entry = {
        code: code,
        profile: targetProfile,
        limitUptime: limitUptime,
        reference: reference || 'MANUAL'
    };
    for (const q of routerQueues.values()) {
        if (!q.users.some(u => u.code === code)) {
            q.users.push({ ...entry });
        }
    }
    console.log(`[QUEUE] Queued user ${code} (${targetProfile}, limit ${limitUptime || 'unlimited'}) for ${routerQueues.size} router(s).`);
}

function queueCommandForAllRouters(cmd) {
    for (const q of routerQueues.values()) {
        q.commands.push(cmd);
    }
}

function isUserPendingOnRouter(code, routerId = 'main') {
    const q = getRouterQueue(routerId);
    return q.users.some(u => u.code === code);
}

function getPendingSyncCount() {
    let total = 0;
    for (const q of routerQueues.values()) {
        total += q.users.length;
    }
    return total;
}

// Helper Function: Generate Secure Voucher Codes (e.g. NV-8A3F)
function generateVoucherCode() {
    return 'NV-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

// Calculate expiration date string based on package profile and payment timestamp
function calculateExpiry(pkgProfile, baseTimeMs = Date.now()) {
    const plan = store.getPlanById(pkgProfile);
    let hours = 1;
    if (plan && plan.durationHours) {
        hours = plan.durationHours;
    } else if (pkgProfile.includes('24-Hour')) {
        hours = 24;
    } else if (pkgProfile.includes('7-Day')) {
        hours = 168;
    } else if (pkgProfile.includes('1-Month')) {
        hours = 720;
    }
    const startMs = Number.isFinite(baseTimeMs) ? baseTimeMs : Date.now();
    return new Date(startMs + hours * 3600 * 1000).toISOString();
}

// Idempotent helper: provisions (or returns existing) voucher for a verified Paystack transaction
function provisionVoucherFromPaystackData(data, { forceQueue = false } = {}) {
    const reference = data.reference;
    const pkg = data.metadata?.package || '1-Hour-3Mbps';
    const matchedPlan = store.getPlanById(pkg);
    const targetProfile = PROFILE_MAP[pkg] || (matchedPlan && matchedPlan.profile) || pkg || '1-Hour-3Mbps';
    const customerPhone = data.metadata?.phone || data.customer?.phone || '';
    const customerName = data.metadata?.name || data.authorization?.sender_name || data.customer?.first_name || 'Customer';
    const amountPaid = (Number(data.amount) || 0) / 100;

    // 1. Return existing in-memory entry if already provisioned
    if (voucherStore.has(reference)) {
        const cached = voucherStore.get(reference);
        if (forceQueue && (!cached.expires_at || new Date(cached.expires_at).getTime() > Date.now())) {
            if (!isUserPendingOnRouter(cached.voucher)) {
                queueUserForRouter(cached.voucher, cached.profile, reference);
            }
        }
        return {
            voucher: cached.voucher,
            profile: cached.profile,
            package: pkg,
            amount: cached.amount || amountPaid,
            expires_at: cached.expires_at,
            phone: cached.phone || customerPhone,
            customer_name: cached.customer_name || customerName,
            isExpired: cached.expires_at ? new Date(cached.expires_at).getTime() <= Date.now() : false
        };
    }

    // 2. Check persistent store before generating a new voucher
    const existingTx = store.getTransactions().find(t => t.reference === reference && t.voucher);
    if (existingTx) {
        const isExpired = existingTx.expires_at ? new Date(existingTx.expires_at).getTime() <= Date.now() : false;
        const entry = {
            voucher: existingTx.voucher,
            profile: existingTx.profile || targetProfile,
            amount: existingTx.amount || amountPaid,
            expires_at: existingTx.expires_at,
            phone: existingTx.customer_phone || customerPhone,
            customer_name: existingTx.customer_name || customerName
        };
        voucherStore.set(reference, entry);
        if (forceQueue && !isExpired) {
            if (!isUserPendingOnRouter(existingTx.voucher)) {
                queueUserForRouter(existingTx.voucher, entry.profile, reference);
            }
        }
        return { ...entry, package: existingTx.package || pkg, isExpired };
    }

    // 3. First-time provisioning for this reference
    const paidMs = data.paid_at ? new Date(data.paid_at).getTime() : Date.now();
    const voucherCode = generateVoucherCode();
    const expiresAt = calculateExpiry(targetProfile, paidMs);
    const isExpired = new Date(expiresAt).getTime() <= Date.now();

    store.addTransaction({
        reference: reference,
        amount: amountPaid,
        channel: data.channel || 'Paystack',
        customer_name: customerName,
        customer_email: data.customer?.email || '',
        customer_phone: customerPhone,
        package: pkg,
        profile: targetProfile,
        voucher: voucherCode,
        status: 'success',
        paid_at: data.paid_at || new Date().toISOString(),
        expires_at: expiresAt,
        whatsapp_sent: false
    });

    store.addVoucher({
        code: voucherCode,
        profile: targetProfile,
        price: amountPaid,
        duration: targetProfile,
        created_at: new Date().toISOString(),
        expires_at: expiresAt,
        source: 'PAYSTACK',
        status: isExpired ? 'expired' : 'active',
        customer_phone: customerPhone,
        reference: reference
    });

    const entry = {
        voucher: voucherCode,
        profile: targetProfile,
        amount: amountPaid,
        expires_at: expiresAt,
        phone: customerPhone,
        customer_name: customerName
    };
    voucherStore.set(reference, entry);

    if (!isExpired) {
        queueUserForRouter(voucherCode, targetProfile, reference);
        createMikrotikUser(voucherCode, voucherCode, targetProfile).catch(() => {});
    }

    return { ...entry, package: pkg, isExpired };
}

// Helper Function: Add User to MikroTik Hotspot via REST API (if direct reachable)
async function createMikrotikUser(username, password, profile) {
    const targetProfile = PROFILE_MAP[profile] || profile || '1-Hour-3Mbps';
    const limitUptime = resolveLimitUptime(targetProfile);
    const payload = {
        name: username,
        password: password,
        profile: targetProfile,
        comment: `Generated by NovaLink (${new Date().toISOString().split('T')[0]})`
    };
    if (limitUptime) {
        payload['limit-uptime'] = limitUptime;
    }
    try {
        const response = await mikrotikClient.put('/ip/hotspot/user', payload);
        return { success: true, data: response.data, profile: targetProfile };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

// -------------------------------------------------------------------
// PUBLIC PLANS & FREE TESTING PASS API
// -------------------------------------------------------------------
function parseRateLimitFromSpeed(speedStr) {
    if (!speedStr) return null;
    const s = String(speedStr).trim().toLowerCase();
    if (s === 'unlimited' || s === '0') return '';
    // Match explicit asymmetric syntax e.g. "10M/20M" or "512k/2M"
    const pair = s.match(/^(\d+(?:\.\d+)?)\s*([mk])?\s*\/\s*(\d+(?:\.\d+)?)\s*([mk])?$/i);
    if (pair) {
        const u1 = (pair[2] || 'm').toUpperCase();
        const u2 = (pair[4] || 'm').toUpperCase();
        return `${Math.round(Number(pair[1]))}${u1}/${Math.round(Number(pair[3]))}${u2}`;
    }
    // Match e.g. "20 Mbps", "50"
    const m = s.match(/(\d+(?:\.\d+)?)/);
    if (!m) return null;
    const num = Math.round(Number(m[1]));
    if (!Number.isFinite(num) || num <= 0) return '';
    return `${num}M/${num}M`;
}

function syncPlanSpeedToRouters(profile, speedStr) {
    const rateLimit = parseRateLimitFromSpeed(speedStr);
    if (rateLimit === null) return;
    const safeProfile = String(profile || '').replace(/"/g, '');
    if (!safeProfile) return;
    const rateAttr = rateLimit ? `rate-limit="${rateLimit}"` : `!rate-limit`;
    // Create profile if missing, update rate-limit, and refresh active sessions on that profile so MAC-cookie users get new speed immediately
    queueCommandForAllRouters(
        `:do { /ip hotspot user profile add name="${safeProfile}" address-pool=hotspot-pool idle-timeout=none shared-users=1 add-mac-cookie=yes mac-cookie-timeout=1d } on-error={}; :do { /ip hotspot user profile set [find where name="${safeProfile}"] ${rateAttr} } on-error={}; :do { :foreach u in=[/ip hotspot user find where profile="${safeProfile}"] do={ :local un [/ip hotspot user get $u name]; :do { /ip hotspot active remove [find where user=$un] } on-error={}; } } on-error={};`
    );
}

function syncFreePlanToRouters() {
    queueCommandForAllRouters(
        `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/free-plan.js" dst-path="hotspot/free-plan.js" check-certificate=no keep-result=yes } on-error={}; :do { /tool fetch url="https://novalink-backend-uyja.onrender.com/free-plan.js" dst-path="flash/hotspot/free-plan.js" check-certificate=no keep-result=yes } on-error={};`
    );
}

app.get('/api/plans', (req, res) => {
    res.json({
        status: true,
        freePlanEnabled: store.isFreePlanEnabled(),
        plans: store.getPlans()
    });
});

app.get('/free-plan.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const freePlan = store.getPlanById('Free-Test-Pass');
    const enabled = store.isFreePlanEnabled();
    const name = (freePlan && freePlan.name) ? freePlan.name : 'Free Testing Pass';
    const duration = (freePlan && freePlan.duration) ? freePlan.duration : 'Unlimited (Until Disabled)';
    const speed = (freePlan && freePlan.speed) ? freePlan.speed : '50 Mbps';
    const activePlans = store.getPlans();
    res.send(
        `window.NOVALINK_FREE_PLAN = ${JSON.stringify({ enabled, id: 'Free-Test-Pass', name, duration, speed })};\nwindow.NOVALINK_PLANS = ${JSON.stringify(activePlans)};`
    );
});

app.all('/api/activate-free-pass', async (req, res) => {
    const returnUrl = req.body?.callback_url || req.query?.callback_url || 'http://192.168.88.1/login';
    const phone = req.body?.phone || req.query?.phone || '';

    if (!store.isFreePlanEnabled()) {
        return res.redirect(`${returnUrl}?error=free_plan_disabled`);
    }

    try {
        const freePlan = store.getPlanById('Free-Test-Pass') || {
            id: 'Free-Test-Pass',
            name: 'Free Testing Pass',
            profile: 'Free-Test-Pass',
            duration: 'Unlimited (Until Disabled)',
            durationHours: 0
        };
        const targetProfile = freePlan.profile || 'Free-Test-Pass';
        const voucherCode = generateVoucherCode();
        const reference = `NV_FREE_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const expiresAt = null; // No expiration until Admin disables Free Testing Pass

        store.addVoucher({
            code: voucherCode,
            profile: targetProfile,
            price: 0,
            duration: freePlan.duration || 'Unlimited (Until Disabled)',
            created_at: new Date().toISOString(),
            expires_at: expiresAt,
            source: 'FREE_TEST',
            status: 'active',
            customer_phone: phone,
            reference: reference
        });

        queueUserForRouter(voucherCode, targetProfile, reference);
        createMikrotikUser(voucherCode, voucherCode, targetProfile).catch(() => {});

        const waitStart = Date.now();
        while (isUserPendingOnRouter(voucherCode) && Date.now() - waitStart < 5500) {
            await new Promise(r => setTimeout(r, 500));
        }

        const qs = new URLSearchParams({
            reference: reference,
            voucher: voucherCode,
            package: freePlan.name || 'Free Testing Pass',
            amount: '0',
            expires_at: '',
            phone: phone
        });
        return res.redirect(`${returnUrl}?${qs.toString()}`);
    } catch (error) {
        console.error('Free Pass Activation Error:', error.message);
        return res.redirect(`${returnUrl}?error=free_plan_error`);
    }
});

// -------------------------------------------------------------------
// 1. INITIALIZE PAYMENT ENDPOINT
// -------------------------------------------------------------------
app.post('/api/initialize-payment', async (req, res) => {
    try {
        const { package: pkg, amount, mac, phone, name, callback_url } = req.body;

        if (!pkg || !amount) {
            return res.status(400).json({ status: false, error: 'Missing package or amount' });
        }

        const reference = `NV_REF_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

        const paystackResponse = await axios.post(
            'https://api.paystack.co/transaction/initialize',
            {
                amount: Math.round(Number(amount) * 100), // Paystack expects amount in Kobo
                email: `customer_${Date.now()}@novalink.com`,
                reference: reference,
                callback_url: callback_url || `http://192.168.88.1/login?reference=${reference}`,
                metadata: {
                    package: pkg,
                    mac: mac || 'N/A',
                    phone: phone || '',
                    name: name || 'Customer'
                }
            },
            {
                headers: {
                    Authorization: `Bearer ${CONFIG.PAYSTACK_SECRET_KEY}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        res.json({
            status: true,
            authorization_url: paystackResponse.data.data.authorization_url,
            reference: reference
        });

    } catch (error) {
        console.error('Payment Init Error:', error.response ? error.response.data : error.message);
        res.status(500).json({ status: false, error: 'Failed to initialize payment gateway.' });
    }
});

// Direct Form Submission Endpoint (Bypasses Client-Side JS Fetch / CORS / WebView limitations)
app.all('/api/initialize-payment-redirect', async (req, res) => {
    try {
        const pkg = req.body?.package || req.query?.package;
        const amount = req.body?.amount || req.query?.amount;
        const mac = req.body?.mac || req.query?.mac || 'N/A';
        const phone = req.body?.phone || req.query?.phone || '';
        const returnUrl = req.body?.callback_url || req.query?.callback_url || 'http://192.168.88.1/login';

        if (!pkg || !amount) {
            return res.redirect(`${returnUrl}?error=missing_plan`);
        }

        const reference = `NV_REF_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const backendOrigin = `https://${req.get('host') || 'novalink-backend-uyja.onrender.com'}`;
        const serverCallbackUrl = `${backendOrigin}/api/payment-callback?return_url=${encodeURIComponent(returnUrl)}`;

        const paystackResponse = await axios.post(
            'https://api.paystack.co/transaction/initialize',
            {
                amount: Math.round(Number(amount) * 100),
                email: `customer_${Date.now()}@novalink.com`,
                reference: reference,
                callback_url: serverCallbackUrl,
                metadata: {
                    package: pkg,
                    mac: mac,
                    phone: phone,
                    name: phone || 'Customer'
                }
            },
            {
                headers: {
                    Authorization: `Bearer ${CONFIG.PAYSTACK_SECRET_KEY}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        if (paystackResponse.data?.status && paystackResponse.data.data?.authorization_url) {
            return res.redirect(paystackResponse.data.data.authorization_url);
        } else {
            return res.redirect(`${returnUrl}?error=gateway_failed`);
        }
    } catch (error) {
        console.error('Payment Init Redirect Error:', error.response?.data || error.message);
        const returnUrl = req.body?.callback_url || req.query?.callback_url || 'http://192.168.88.1/login';
        return res.redirect(`${returnUrl}?error=gateway_init_error`);
    }
});

// Server-Side Paystack Redirect Callback (Verifies payment before returning to router portal)
app.get('/api/payment-callback', async (req, res) => {
    const returnUrl = req.query.return_url || 'http://192.168.88.1/login';
    const rawRef = req.query.reference || req.query.trxref;
    const reference = Array.isArray(rawRef) ? rawRef[0] : rawRef;

    if (!reference) {
        return res.redirect(`${returnUrl}?error=gateway_failed`);
    }

    try {
        if (CONFIG.PAYSTACK_SECRET_KEY) {
            const verifyRes = await axios.get(
                `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
                {
                    headers: { Authorization: `Bearer ${CONFIG.PAYSTACK_SECRET_KEY}` },
                    timeout: 8000
                }
            );

            const data = verifyRes.data?.data;
            if (data && data.status === 'success') {
                const provisioned = provisionVoucherFromPaystackData(data);

                // Wait up to 5.5s for MikroTik 5s sync loop to pull the new voucher before auto-login
                const waitStart = Date.now();
                while (isUserPendingOnRouter(provisioned.voucher) && Date.now() - waitStart < 5500) {
                    await new Promise(r => setTimeout(r, 500));
                }

                const qs = new URLSearchParams({
                    reference: reference,
                    voucher: provisioned.voucher,
                    package: provisioned.profile,
                    amount: String(provisioned.amount || ''),
                    expires_at: provisioned.expires_at || '',
                    phone: provisioned.phone || ''
                });
                return res.redirect(`${returnUrl}?${qs.toString()}`);
            }
        }
    } catch (error) {
        console.error('Payment Callback Verify Error:', error.response?.data || error.message);
    }

    // Fallback: return reference so portal polling can complete verification
    return res.redirect(`${returnUrl}?reference=${encodeURIComponent(reference)}`);
});

// -------------------------------------------------------------------
// 2. PAYSTACK WEBHOOK LISTENER
// -------------------------------------------------------------------
app.post('/webhook/paystack', async (req, res) => {
    try {
        // Validate Paystack HMAC Signature
        const hash = crypto
            .createHmac('sha512', CONFIG.PAYSTACK_SECRET_KEY)
            .update(req.rawBody)
            .digest('hex');

        if (hash !== req.headers['x-paystack-signature']) {
            console.warn('Unauthorized Paystack Webhook attempt!');
            return res.status(401).send('Invalid signature');
        }

        const event = req.body;

        if (event.event === 'charge.success') {
            const provisioned = provisionVoucherFromPaystackData(event.data);
            console.log(`Webhook confirmed ref: ${event.data.reference}, Voucher: ${provisioned.voucher}, Phone: ${provisioned.phone}`);
        }

        res.sendStatus(200);
    } catch (error) {
        console.error('Webhook Error:', error.message);
        res.sendStatus(500);
    }
});

// -------------------------------------------------------------------
// 3. GET VOUCHER POLLING ENDPOINT (with Paystack direct verify fallback)
// -------------------------------------------------------------------
app.get('/api/get-voucher', async (req, res) => {
    const reference = req.query.ref;
    if (!reference) {
        return res.status(400).json({ status: 'error', message: 'Missing reference' });
    }

    // 1. Return immediately if already provisioned in memory
    if (voucherStore.has(reference)) {
        const item = voucherStore.get(reference);
        return res.json({
            status: 'success',
            voucher: item.voucher || item,
            profile: item.profile || 'Hotspot Pass',
            amount: item.amount || 0,
            expires_at: item.expires_at || null,
            phone: item.phone || ''
        });
    }

    // 2. Check persistent store if webhook already saved it
    const savedTx = store.getTransactions().find(t => t.reference === reference);
    if (savedTx && savedTx.status === 'success' && savedTx.voucher) {
        return res.json({
            status: 'success',
            voucher: savedTx.voucher,
            profile: savedTx.profile,
            amount: savedTx.amount || 0,
            expires_at: savedTx.expires_at,
            phone: savedTx.customer_phone || ''
        });
    }

    // 3. Direct Paystack Verification Fallback
    try {
        if (CONFIG.PAYSTACK_SECRET_KEY) {
            const verifyRes = await axios.get(
                `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
                {
                    headers: { Authorization: `Bearer ${CONFIG.PAYSTACK_SECRET_KEY}` },
                    timeout: 5000
                }
            );

            if (verifyRes.data?.data?.status === 'success') {
                const provisioned = provisionVoucherFromPaystackData(verifyRes.data.data);
                console.log(`Direct verification verified payment for ${reference}. Code: ${provisioned.voucher}, Phone: ${provisioned.phone}`);

                return res.json({
                    status: 'success',
                    voucher: provisioned.voucher,
                    profile: provisioned.profile,
                    amount: provisioned.amount || 0,
                    expires_at: provisioned.expires_at,
                    phone: provisioned.phone || ''
                });
            }
        }
    } catch (e) {
        // Ignored during polling
    }

    res.json({ status: 'pending', message: 'Voucher not ready yet.' });
});

// -------------------------------------------------------------------
// ROUTER HEARTBEAT API (CGNAT Active Sessions Ingestion)
// -------------------------------------------------------------------
app.post('/api/router/heartbeat', (req, res) => {
    const pin = req.query.pin;
    if (pin !== CONFIG.ADMIN_PIN) {
        return res.status(401).send('# Unauthorized PIN\r\n');
    }
    if (Array.isArray(req.body?.users)) {
        latestRouterActiveUsers = req.body.users;
        lastRouterHeartbeat = Date.now();
    }
    res.json({ status: true, count: latestRouterActiveUsers.length });
});

let latestRouterDiag = { updatedAt: null, data: null };
app.post('/api/router/diag', express.text({ type: '*/*', limit: '1mb' }), (req, res) => {
    const pin = req.query.pin;
    if (pin !== CONFIG.ADMIN_PIN) {
        return res.status(401).send('Unauthorized');
    }
    latestRouterDiag = {
        updatedAt: new Date().toISOString(),
        data: req.body
    };
    res.json({ status: true });
});

app.get('/api/admin/diag', (req, res) => {
    const pin = req.headers['x-admin-pin'] || req.query.pin;
    if (pin !== CONFIG.ADMIN_PIN) {
        return res.status(401).json({ status: false, error: 'Unauthorized PIN' });
    }
    res.json({ status: true, ...latestRouterDiag });
});

// -------------------------------------------------------------------
// ADMIN ENDPOINTS
// -------------------------------------------------------------------

// Middleware to protect admin routes with PIN
function requireAdmin(req, res, next) {
    const pin = req.headers['x-admin-pin'] || req.query.pin || req.body?.pin;
    if (pin !== CONFIG.ADMIN_PIN) {
        return res.status(401).json({ status: false, error: 'Unauthorized PIN' });
    }
    next();
}

// Admin: Connected Routers & Network Diagnostics
app.get('/api/admin/network-status', requireAdmin, (req, res) => {
    const now = Date.now();
    const routers = [];
    for (const [id, q] of routerQueues.entries()) {
        routers.push({
            id,
            online: q.lastSync > 0 && (now - q.lastSync < 30000),
            lastSync: q.lastSync ? new Date(q.lastSync).toISOString() : null,
            pendingUsers: q.users.length,
            pendingCommands: q.commands.length,
            roamingConfigured: Boolean(q.roamingConfigured)
        });
    }
    res.json({
        status: true,
        heartbeatOnline: lastRouterHeartbeat > 0 && (now - lastRouterHeartbeat < 45000),
        lastHeartbeat: lastRouterHeartbeat ? new Date(lastRouterHeartbeat).toISOString() : null,
        activeHotspotUsers: latestRouterActiveUsers.length,
        routers,
        diag: latestRouterDiag
    });
});

app.post('/api/admin/run-network-diag', requireAdmin, (req, res) => {
    const pin = CONFIG.ADMIN_PIN;
    const diagCmd = [
        `:local d "";`,
        `:foreach p in=[/ip pool find] do={ :set d ($d . "POOL: " . [/ip pool get $p name] . "=" . [/ip pool get $p ranges] . "\\n"); };`,
        `:foreach dhs in=[/ip dhcp-server network find] do={ :set d ($d . "DHCP: " . [/ip dhcp-server network get $dhs address] . " gw=" . [/ip dhcp-server network get $dhs gateway] . " dns=" . [/ip dhcp-server network get $dhs dns-server] . "\\n"); };`,
        `:foreach h in=[/ip hotspot find] do={ :set d ($d . "HOTSPOT: " . [/ip hotspot get $h name] . " iface=" . [/ip hotspot get $h interface] . " addr-per-mac=" . [/ip hotspot get $h addresses-per-mac] . "\\n"); };`,
        `:foreach b in=[/interface bridge port find] do={ :set d ($d . "PORT: " . [/interface bridge port get $b interface] . " bridge=" . [/interface bridge port get $b bridge] . " inactive=" . [/interface bridge port get $b inactive] . "\\n"); };`,
        `:foreach ipb in=[/ip hotspot ip-binding find] do={ :set d ($d . "BINDING: mac=" . [/ip hotspot ip-binding get $ipb mac-address] . " addr=" . [/ip hotspot ip-binding get $ipb address] . " type=" . [/ip hotspot ip-binding get $ipb type] . "\\n"); };`,
        `:set d ($d . "ACTIVE_SESSIONS=" . [:len [/ip hotspot active find]] . " MAC_COOKIES=" . [:len [/ip hotspot cookie find]] . "\\n");`,
        `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/api/router/diag?pin=${pin}" http-method=post http-data=$d check-certificate=no output=none } on-error={};`
    ].join(' ');
    queueCommandForAllRouters(diagCmd);
    res.json({ status: true, queued: true });
});

// Admin: Analytics & Stats
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
    try {
        const stats = store.getStats();
        const isOnline = Date.now() - lastRouterHeartbeat < 45000;
        res.json({
            status: true,
            stats: {
                ...stats,
                activeHotspotUsers: latestRouterActiveUsers.length,
                pendingSyncCount: getPendingSyncCount(),
                routerOnline: isOnline,
                connectedRouters: routerQueues.size
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, error: error.message });
    }
});

// Admin: Transactions Log
app.get('/api/admin/transactions', requireAdmin, (req, res) => {
    const { search } = req.query;
    const transactions = store.getTransactions({ search });
    res.json({ status: true, count: transactions.length, transactions });
});

// Admin: Vouchers List
app.get('/api/admin/vouchers', requireAdmin, (req, res) => {
    const { search, status } = req.query;
    const vouchers = store.getVouchers({ search, status });
    res.json({ status: true, count: vouchers.length, vouchers });
});

// Admin: Delete / Revoke Voucher
app.post('/api/admin/delete-voucher', requireAdmin, (req, res) => {
    const { code } = req.body;
    if (!code) return res.status(400).json({ status: false, error: 'Missing voucher code' });
    const deleted = store.deleteVoucher(code);
    // Queue removal command on all routers
    queueCommandForAllRouters(`:do { /ip hotspot user remove [find where name="${code}"] } on-error={}; :do { /ip hotspot active remove [find where user="${code}"] } on-error={}; :do { /ip hotspot cookie remove [find where user="${code}"] } on-error={};`);
    res.json({ status: true, success: deleted });
});

// Admin: Manage Plans (Get / Save / Delete)
app.get('/api/admin/plans', requireAdmin, (req, res) => {
    res.json({ status: true, plans: store.getAllPlans() });
});

app.post('/api/admin/plans', requireAdmin, (req, res) => {
    const plan = req.body.plan;
    if (!plan || !plan.id || plan.price === undefined || plan.price === null) {
        return res.status(400).json({ status: false, error: 'Invalid plan data' });
    }
    if (plan.speed && /^\d+(\.\d+)?$/.test(String(plan.speed).trim())) {
        plan.speed = `${String(plan.speed).trim()} Mbps`;
    }
    const existing = store.getPlanById(plan.id);
    const merged = existing ? { ...existing, ...plan } : plan;
    store.savePlan(merged);
    syncPlanSpeedToRouters(merged.profile || merged.id, merged.speed);
    syncFreePlanToRouters();
    res.json({ status: true, success: true, plan: merged });
});

app.post('/api/admin/toggle-plan', requireAdmin, (req, res) => {
    const { id, active } = req.body;
    if (!id || typeof active !== 'boolean') {
        return res.status(400).json({ status: false, error: 'Missing plan id or active boolean' });
    }
    const updated = store.setPlanActive(id, active);
    if (!updated) {
        return res.status(404).json({ status: false, error: 'Plan not found' });
    }

    // When disabling Free Testing Pass, immediately expire & disconnect all free pass users
    if ((id === 'Free-Test-Pass' || updated.isFree) && active === false) {
        const revoked = store.expireFreeTestVouchers();
        if (revoked.length > 0) {
            latestRouterActiveUsers = latestRouterActiveUsers.filter(u => !revoked.includes(u.user));
        }
        queueCommandForAllRouters(
            `:do { :foreach u in=[/ip hotspot user find where profile="Free-Test-Pass"] do={ :local un [/ip hotspot user get $u name]; :do { /ip hotspot active remove [find where user=$un] } on-error={}; :do { /ip hotspot cookie remove [find where user=$un] } on-error={}; :do { /ip hotspot user remove $u } on-error={}; } } on-error={};`
        );
    }

    syncFreePlanToRouters();
    res.json({ status: true, success: true, plan: updated, freePlanEnabled: store.isFreePlanEnabled() });
});

app.post('/api/admin/delete-plan', requireAdmin, (req, res) => {
    const { id } = req.body;
    if (!id) return res.status(400).json({ status: false, error: 'Missing plan ID' });
    store.deletePlan(id);
    syncFreePlanToRouters();
    res.json({ status: true, success: true });
});

// Admin: Batch Voucher Generation
app.post('/api/admin/generate-vouchers', requireAdmin, async (req, res) => {
    const { package: pkg, quantity } = req.body;
    const qty = parseInt(quantity) || 1;
    const targetProfile = PROFILE_MAP[pkg] || pkg || '1-Hour-3Mbps';
    const plan = store.getPlanById(targetProfile);
    const price = plan ? plan.price : 100;
    const expiresAt = calculateExpiry(targetProfile);

    const newVouchers = [];
    for (let i = 0; i < qty; i++) {
        const code = generateVoucherCode();
        // Queue for router pull sync with enforced limit-uptime!
        queueUserForRouter(code, targetProfile, 'ADMIN_BATCH');

        const vObj = {
            code: code,
            profile: targetProfile,
            price: price,
            duration: plan?.duration || targetProfile,
            created_at: new Date().toISOString(),
            expires_at: expiresAt,
            source: 'ADMIN_CASH',
            status: 'active'
        };
        newVouchers.push(vObj);

        // Attempt direct push in background
        createMikrotikUser(code, code, targetProfile).catch(() => {});
    }

    store.addVouchers(newVouchers);

    res.json({
        status: true,
        success: true,
        count: newVouchers.length,
        vouchers: newVouchers
    });
});

// Admin: Active Sessions (Served via CGNAT Heartbeat)
app.get('/api/admin/active-users', requireAdmin, (req, res) => {
    res.json({
        status: true,
        online: Date.now() - lastRouterHeartbeat < 45000,
        lastSeen: lastRouterHeartbeat ? new Date(lastRouterHeartbeat).toISOString() : null,
        users: latestRouterActiveUsers
    });
});

// Admin: Disconnect active hotspot session (Queued via Router Sync)
app.post('/api/admin/disconnect-user', requireAdmin, (req, res) => {
    const { user } = req.body;
    if (!user) return res.status(400).json({ status: false, error: 'Missing username' });

    // Queue disconnect script for all routers
    queueCommandForAllRouters(`:do { /ip hotspot active remove [find where user="${user}"] } on-error={}; :do { /ip hotspot cookie remove [find where user="${user}"] } on-error={};`);
    
    // Remove from in-memory cache immediately
    latestRouterActiveUsers = latestRouterActiveUsers.filter(u => u.user !== user);

    res.json({ status: true, success: true, queued: true });
});

// Admin: Execute Router Command via Sync Queue
app.post('/api/admin/exec-router-cmd', requireAdmin, (req, res) => {
    const { cmd } = req.body;
    if (!cmd) return res.status(400).json({ status: false, error: 'Missing cmd' });
    queueCommandForAllRouters(cmd);
    res.json({ status: true, queued: cmd });
});

// Admin: Verify Customer Payment by Reference
app.post('/api/admin/verify-payment', requireAdmin, async (req, res) => {
    const { reference } = req.body;

    if (!reference) {
        return res.status(400).json({ status: false, error: 'Missing reference' });
    }

    try {
        const verifyRes = await axios.get(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference.trim())}`,
            {
                headers: { Authorization: `Bearer ${CONFIG.PAYSTACK_SECRET_KEY}` },
                timeout: 8000
            }
        );

        const data = verifyRes.data?.data;
        if (!data || data.status !== 'success') {
            return res.status(400).json({
                status: false,
                error: `Payment is not confirmed. Status: ${data?.status || 'Not found'}`
            });
        }

        const provisioned = provisionVoucherFromPaystackData(data, { forceQueue: true });

        res.json({
            status: true,
            success: true,
            reference: data.reference,
            amount: provisioned.amount,
            channel: data.channel,
            paid_at: data.paid_at,
            customer_name: provisioned.customer_name,
            customer_email: data.customer?.email,
            customer_phone: provisioned.phone,
            package: provisioned.package,
            profile: provisioned.profile,
            voucher: provisioned.voucher,
            expires_at: provisioned.expires_at,
            expired: provisioned.isExpired,
            routerProvisioned: !provisioned.isExpired,
            routerError: null
        });

    } catch (error) {
        console.error('Admin Verify Error:', error.response?.data || error.message);
        res.status(500).json({
            status: false,
            error: error.response?.data?.message || 'Failed to verify transaction with Paystack'
        });
    }
});

// -------------------------------------------------------------------
// WALL-CLOCK VOUCHER EXPIRY ENFORCEMENT
// -------------------------------------------------------------------
function sweepExpiredVouchers() {
    const expiredCodes = store.expireOldVouchers();
    if (expiredCodes.length > 0) {
        expiredCodes.forEach(code => {
            queueCommandForAllRouters(
                `:do { /ip hotspot user remove [find where name="${code}"] } on-error={}; :do { /ip hotspot active remove [find where user="${code}"] } on-error={}; :do { /ip hotspot cookie remove [find where user="${code}"] } on-error={};`
            );
            latestRouterActiveUsers = latestRouterActiveUsers.filter(u => u.user !== code);
        });
        console.log(`[EXPIRY] Expired & queued router removal for: ${expiredCodes.join(', ')}`);
    }
}

setInterval(sweepExpiredVouchers, 30000);

// -------------------------------------------------------------------
// MIKROTIK ROUTER PULL SYNC (.RSC) — MULTI-AREA / MULTI-ROUTER READY
// -------------------------------------------------------------------
app.get('/api/router-sync.rsc', (req, res) => {
    const pin = req.query.pin;
    if (pin !== CONFIG.ADMIN_PIN) {
        return res.status(401).send('# Unauthorized PIN\r\n');
    }

    sweepExpiredVouchers();

    const routerId = (req.query.router || 'main').toString().trim() || 'main';
    const q = getRouterQueue(routerId);
    q.lastSync = Date.now();

    if (q.roamingConfigured && q.users.length === 0 && q.commands.length === 0) {
        res.setHeader('Content-Type', 'text/plain');
        return res.send('# NovaLink: No pending users\r\n');
    }

    let script = `# NovaLink Hotspot Auto-Sync Script (Router: ${routerId})\r\n`;

    // Configure seamless AP roaming (MAC-cookie auth tied to each plan's duration, no trial bypass) once per boot
    if (!q.roamingConfigured) {
        q.roamingConfigured = true;
        script += `:do { /ip hotspot set [find] addresses-per-mac=2 } on-error={}\r\n`;
        script += `:do { /ip hotspot profile set [find] login-by=cookie,http-chap,http-pap http-cookie-lifetime=30d } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="default"] add-mac-cookie=no } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="1-Hour-3Mbps"] add-mac-cookie=yes mac-cookie-timeout=1h rate-limit="20M/20M" } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="24-Hours-5Mbps"] add-mac-cookie=yes mac-cookie-timeout=1d } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="7-Days-5Mbps"] add-mac-cookie=yes mac-cookie-timeout=1w } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="1-Month-5Mbps"] add-mac-cookie=yes mac-cookie-timeout=4w2d } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile add name="Free-Test-Pass" address-pool=hotspot-pool idle-timeout=none rate-limit="50M/50M" shared-users=1 add-mac-cookie=yes mac-cookie-timeout=4w2d } on-error={}\r\n`;
        script += `:do { /ip hotspot user profile set [find where name="Free-Test-Pass"] idle-timeout=none rate-limit="50M/50M" shared-users=1 add-mac-cookie=yes mac-cookie-timeout=4w2d } on-error={}\r\n`;
        store.getAllPlans().forEach(p => {
            const rl = parseRateLimitFromSpeed(p.speed);
            if (rl !== null && p.profile) {
                const attr = rl ? `rate-limit="${rl}"` : `!rate-limit`;
                script += `:do { /ip hotspot user profile set [find where name="${p.profile}"] ${attr} } on-error={}\r\n`;
            }
        });
        script += `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/login.html" dst-path="hotspot/login.html" check-certificate=no keep-result=yes } on-error={}\r\n`;
        script += `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/login.html" dst-path="flash/hotspot/login.html" check-certificate=no keep-result=yes } on-error={}\r\n`;
        script += `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/free-plan.js" dst-path="hotspot/free-plan.js" check-certificate=no keep-result=yes } on-error={}\r\n`;
        script += `:do { /tool fetch url="https://novalink-backend-uyja.onrender.com/free-plan.js" dst-path="flash/hotspot/free-plan.js" check-certificate=no keep-result=yes } on-error={}\r\n`;
    }

    // 1. Execute any pending disconnects, revocations, or admin commands
    while (q.commands.length > 0) {
        const cmd = q.commands.shift();
        script += `${cmd}\r\n`;
    }

    // 2. Add new/active users with enforced limit-uptime (when timed) and profile
    const count = q.users.length;
    while (q.users.length > 0) {
        const u = q.users.shift();
        const limitPart = u.limitUptime ? ` limit-uptime="${u.limitUptime}"` : '';
        script += `:do { /ip hotspot user add name="${u.code}" password="${u.code}" profile="${u.profile}"${limitPart} comment="NovaLink Sync Ref: ${u.reference}" } on-error={}\r\n`;
    }

    console.log(`[SYNC:${routerId}] Dispatched ${count} user additions & roaming config to MikroTik.`);
    res.setHeader('Content-Type', 'text/plain');
    res.send(script);
});

// Health check endpoint
app.get('/', (req, res) => {
    res.send('NovaLink Payment Bridge & Admin Engine is online.');
});

// Start Server
app.listen(CONFIG.PORT, () => {
    sweepExpiredVouchers();
    console.log(`NovaLink Payment Bridge & Admin Engine running on port ${CONFIG.PORT}`);
});
