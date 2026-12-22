const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');

const DEFAULT_PLANS = [
    {
        id: '1-Hour-3Mbps',
        name: '1 Hour Pass',
        profile: '1-Hour-3Mbps',
        price: 100,
        duration: '1 Hour',
        durationHours: 1,
        speed: '20 Mbps',
        active: true
    },
    {
        id: '24-Hours-5Mbps',
        name: '24 Hours Pass',
        profile: '24-Hours-5Mbps',
        price: 200,
        duration: '24 Hours',
        durationHours: 24,
        speed: '5 Mbps',
        active: true
    },
    {
        id: '7-Days-5Mbps',
        name: '7 Days Pass',
        profile: '7-Days-5Mbps',
        price: 1200,
        duration: '7 Days',
        durationHours: 168,
        speed: '5 Mbps',
        active: true
    },
    {
        id: '1-Month-5Mbps',
        name: '1 Month Pass',
        profile: '1-Month-5Mbps',
        price: 3000,
        duration: '30 Days',
        durationHours: 720,
        speed: '5 Mbps',
        active: true
    },
    {
        id: 'Free-Test-Pass',
        name: 'Free Testing Pass',
        profile: 'Free-Test-Pass',
        price: 0,
        duration: 'Unlimited (Until Disabled)',
        durationHours: 0,
        speed: '50 Mbps',
        isFree: true,
        active: false
    }
];

const DEFAULT_ACCESS_POINTS = [
    {
        id: 'ap-1',
        name: 'AP-1 (Main / Reception)',
        port: 'ether3',
        ip: '192.168.88.2',
        mac: '8C:30:66:6A:EC:04',
        model: 'UniFi U7-Pro',
        rangeMeters: 35,
        range5GhzMeters: 22,
        channel2g: '11',
        channel5g: '40',
        x: 28,
        y: 42
    },
    {
        id: 'ap-2',
        name: 'AP-2 (Wing B)',
        port: 'ether4',
        ip: '192.168.88.3',
        mac: '8C:30:66:6A:EF:C4',
        model: 'UniFi U7-Pro',
        rangeMeters: 35,
        range5GhzMeters: 22,
        channel2g: '1',
        channel5g: '36',
        x: 78,
        y: 28
    },
    {
        id: 'ap-3',
        name: 'AP-3 (Wing C)',
        port: 'ether5',
        ip: '192.168.88.84',
        mac: '8C:30:66:6A:C2:E8',
        model: 'UniFi U7-Pro',
        rangeMeters: 35,
        range5GhzMeters: 22,
        channel2g: '6',
        channel5g: '48',
        x: 70,
        y: 62
    }
];

const DEFAULT_MAP_CONFIG = {
    widthMeters: 120,
    heightMeters: 80,
    environment: 'indoor'
};

class Store {
    constructor() {
        this.data = {
            transactions: [],
            vouchers: [],
            webhookLogs: [],
            plans: DEFAULT_PLANS,
            accessPoints: DEFAULT_ACCESS_POINTS,
            mapConfig: { ...DEFAULT_MAP_CONFIG },
            settings: {
                currency: 'NGN',
                supportPhone: '',
                whatsappTemplate: 'Hello {name}, your NovaLink Wi-Fi voucher code is: *{voucher}* ({plan}). Valid until: {expires}. Connect at http://192.168.88.1'
            }
        };
        this.init();
    }

    init() {
        try {
            if (!fs.existsSync(DATA_DIR)) {
                fs.mkdirSync(DATA_DIR, { recursive: true });
            }
            if (fs.existsSync(DB_FILE)) {
                const raw = fs.readFileSync(DB_FILE, 'utf-8');
                const parsed = JSON.parse(raw);
                this.data = {
                    ...this.data,
                    ...parsed,
                    webhookLogs: Array.isArray(parsed.webhookLogs) ? parsed.webhookLogs : [],
                    accessPoints: Array.isArray(parsed.accessPoints) && parsed.accessPoints.length ? parsed.accessPoints : DEFAULT_ACCESS_POINTS,
                    mapConfig: parsed.mapConfig ? { ...DEFAULT_MAP_CONFIG, ...parsed.mapConfig } : { ...DEFAULT_MAP_CONFIG },
                    plans: parsed.plans && parsed.plans.length ? parsed.plans : DEFAULT_PLANS
                };
                const existingFree = this.data.plans.find(p => p.id === 'Free-Test-Pass');
                if (!existingFree) {
                    this.data.plans.push({
                        id: 'Free-Test-Pass',
                        name: 'Free Testing Pass',
                        profile: 'Free-Test-Pass',
                        price: 0,
                        duration: 'Unlimited (Until Disabled)',
                        durationHours: 0,
                        speed: '50 Mbps',
                        isFree: true,
                        active: false
                    });
                    this.save();
                } else if (existingFree.durationHours !== 0 || existingFree.speed === '3 Mbps') {
                    existingFree.duration = 'Unlimited (Until Disabled)';
                    existingFree.durationHours = 0;
                    if (existingFree.speed === '3 Mbps') existingFree.speed = '50 Mbps';
                    this.save();
                }
                const oneHourPlan = this.data.plans.find(p => p.id === '1-Hour-3Mbps');
                if (oneHourPlan && oneHourPlan.speed === '3 Mbps') {
                    oneHourPlan.speed = '20 Mbps';
                    this.save();
                }
            } else {
                this.save();
            }
        } catch (e) {
            console.error('[STORAGE] Failed to initialize store:', e.message);
        }
    }

    save() {
        try {
            const tempFile = `${DB_FILE}.tmp`;
            fs.writeFileSync(tempFile, JSON.stringify(this.data, null, 2), 'utf-8');
            fs.renameSync(tempFile, DB_FILE);
        } catch (e) {
            console.error('[STORAGE] Failed to save store:', e.message);
        }
    }

    // --- PLANS ---
    getPlans() {
        return this.data.plans.filter(p => p.active !== false);
    }

    getAllPlans() {
        return this.data.plans;
    }

    getPlanById(id) {
        return this.data.plans.find(p => p.id === id || p.profile === id);
    }

    savePlan(planData) {
        const index = this.data.plans.findIndex(p => p.id === planData.id);
        if (index >= 0) {
            this.data.plans[index] = { ...this.data.plans[index], ...planData };
        } else {
            this.data.plans.push(planData);
        }
        this.save();
        return planData;
    }

    setPlanActive(planId, active) {
        const plan = this.data.plans.find(p => p.id === planId || p.profile === planId);
        if (!plan) return null;
        plan.active = Boolean(active);
        this.save();
        return plan;
    }

    isFreePlanEnabled() {
        const freePlan = this.data.plans.find(p => p.id === 'Free-Test-Pass' || p.isFree);
        return Boolean(freePlan && freePlan.active === true);
    }

    deletePlan(planId) {
        this.data.plans = this.data.plans.filter(p => p.id !== planId);
        this.save();
        return true;
    }

    // --- TRANSACTIONS ---
    addTransaction(tx) {
        // Prevent duplicate reference entries
        const existingIdx = this.data.transactions.findIndex(t => t.reference === tx.reference);
        if (existingIdx >= 0) {
            this.data.transactions[existingIdx] = { ...this.data.transactions[existingIdx], ...tx };
        } else {
            this.data.transactions.unshift(tx);
        }
        this.save();
        return tx;
    }

    getTransactions(query = {}) {
        let list = [...this.data.transactions];
        list.sort((a, b) => new Date(b.paid_at || b.created_at || b.createdAt || 0).getTime() - new Date(a.paid_at || a.created_at || a.createdAt || 0).getTime());
        if (query.search) {
            const s = query.search.toLowerCase().trim();
            list = list.filter(t => 
                (t.reference && t.reference.toLowerCase().includes(s)) ||
                (t.voucher && t.voucher.toLowerCase().includes(s)) ||
                (t.customer_phone && t.customer_phone.includes(s)) ||
                (t.customer_name && t.customer_name.toLowerCase().includes(s))
            );
        }
        return list;
    }

    // --- VOUCHERS ---
    addVoucher(v) {
        const existing = this.data.vouchers.findIndex(item => item.code === v.code);
        if (existing >= 0) {
            this.data.vouchers[existing] = { ...this.data.vouchers[existing], ...v };
        } else {
            this.data.vouchers.unshift(v);
        }
        this.save();
        return v;
    }

    addVouchers(vouchers) {
        vouchers.forEach(v => {
            const existing = this.data.vouchers.findIndex(item => item.code === v.code);
            if (existing >= 0) {
                this.data.vouchers[existing] = { ...this.data.vouchers[existing], ...v };
            } else {
                this.data.vouchers.unshift(v);
            }
        });
        this.save();
        return vouchers;
    }

    getVouchers(filter = {}) {
        let list = [...this.data.vouchers];
        if (filter.search) {
            const s = filter.search.toLowerCase().trim();
            list = list.filter(v => 
                (v.code && v.code.toLowerCase().includes(s)) ||
                (v.profile && v.profile.toLowerCase().includes(s)) ||
                (v.reference && v.reference.toLowerCase().includes(s))
            );
        }
        if (filter.status && filter.status !== 'all') {
            list = list.filter(v => v.status === filter.status);
        }
        return list;
    }

    deleteVoucher(code) {
        const before = this.data.vouchers.length;
        this.data.vouchers = this.data.vouchers.filter(v => v.code !== code);
        this.save();
        return this.data.vouchers.length < before;
    }

    expireOldVouchers() {
        const now = Date.now();
        const newlyExpired = [];
        let changed = false;
        this.data.vouchers.forEach(v => {
            if (v.status === 'active' && v.expires_at) {
                const expTime = new Date(v.expires_at).getTime();
                if (!isNaN(expTime) && now >= expTime) {
                    v.status = 'expired';
                    newlyExpired.push(v.code);
                    changed = true;
                }
            }
        });
        if (changed) {
            this.save();
        }
        return newlyExpired;
    }

    expireFreeTestVouchers() {
        const revoked = [];
        let changed = false;
        this.data.vouchers.forEach(v => {
            if (v.status === 'active' && (v.source === 'FREE_TEST' || v.profile === 'Free-Test-Pass')) {
                v.status = 'expired';
                v.expires_at = new Date().toISOString();
                revoked.push(v.code);
                changed = true;
            }
        });
        if (changed) {
            this.save();
        }
        return revoked;
    }

    // --- PAYSTACK WEBHOOK LOGS ---
    addWebhookLog(entry) {
        if (!Array.isArray(this.data.webhookLogs)) this.data.webhookLogs = [];
        this.data.webhookLogs.unshift({
            id: `wh_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
            receivedAt: new Date().toISOString(),
            ...entry
        });
        if (this.data.webhookLogs.length > 200) {
            this.data.webhookLogs = this.data.webhookLogs.slice(0, 200);
        }
        this.save();
    }

    getWebhookLogs(limit = 100) {
        return (this.data.webhookLogs || []).slice(0, limit);
    }

    // --- ACCESS POINTS & COVERAGE MAP ---
    getAccessPoints() {
        return Array.isArray(this.data.accessPoints) && this.data.accessPoints.length
            ? this.data.accessPoints
            : DEFAULT_ACCESS_POINTS;
    }

    getMapConfig() {
        return this.data.mapConfig || { ...DEFAULT_MAP_CONFIG };
    }

    saveAccessPointsConfig({ accessPoints, mapConfig }) {
        if (Array.isArray(accessPoints) && accessPoints.length > 0) {
            this.data.accessPoints = accessPoints.map((ap, i) => ({
                id: String(ap.id || `ap-${i + 1}`).trim(),
                name: String(ap.name || `AP-${i + 1}`).trim(),
                port: String(ap.port || '').trim(),
                ip: String(ap.ip || '').trim(),
                mac: String(ap.mac || '').trim().toUpperCase(),
                model: String(ap.model || 'UniFi U7-Pro').trim(),
                rangeMeters: Math.max(5, Math.min(500, Number(ap.rangeMeters) || 35)),
                range5GhzMeters: Math.max(5, Math.min(300, Number(ap.range5GhzMeters) || 22)),
                channel2g: String(ap.channel2g || '').trim(),
                channel5g: String(ap.channel5g || '').trim(),
                x: Math.max(0, Number(ap.x) || 0),
                y: Math.max(0, Number(ap.y) || 0)
            }));
        }
        if (mapConfig && typeof mapConfig === 'object') {
            this.data.mapConfig = {
                widthMeters: Math.max(30, Math.min(1000, Number(mapConfig.widthMeters) || 120)),
                heightMeters: Math.max(20, Math.min(1000, Number(mapConfig.heightMeters) || 80)),
                environment: mapConfig.environment === 'outdoor' ? 'outdoor' : 'indoor'
            };
        }
        this.save();
        return {
            accessPoints: this.getAccessPoints(),
            mapConfig: this.getMapConfig()
        };
    }

    // --- STATS ---
    getStats() {
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
        const startOfYear = new Date(now.getFullYear(), 0, 1).getTime();

        let totalRevenue = 0;
        let todayRevenue = 0;
        let monthRevenue = 0;
        let yearRevenue = 0;
        let totalSold = 0;
        let todaySold = 0;
        let monthSold = 0;
        let yearSold = 0;

        const dailyMap = new Map();
        const monthlyMap = new Map();
        const yearlyMap = new Map();

        const recordSale = (amt, rawDate) => {
            totalRevenue += amt;
            totalSold += 1;
            const d = new Date(rawDate || 0);
            const ts = d.getTime();
            if (!Number.isFinite(ts) || ts <= 0) return;

            if (ts >= startOfToday) { todayRevenue += amt; todaySold += 1; }
            if (ts >= startOfMonth) { monthRevenue += amt; monthSold += 1; }
            if (ts >= startOfYear) { yearRevenue += amt; yearSold += 1; }

            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const dayKey = `${yyyy}-${mm}-${dd}`;
            const monthKey = `${yyyy}-${mm}`;
            const yearKey = `${yyyy}`;

            const addTo = (map, key) => {
                const cur = map.get(key) || { period: key, revenue: 0, count: 0 };
                cur.revenue += amt;
                cur.count += 1;
                map.set(key, cur);
            };
            addTo(dailyMap, dayKey);
            addTo(monthlyMap, monthKey);
            addTo(yearlyMap, yearKey);
        };

        this.data.transactions.forEach(t => {
            if (t.status === 'success') {
                recordSale(Number(t.amount) || 0, t.paid_at || t.created_at || t.createdAt);
            }
        });

        // Also add admin-generated cash vouchers to counts
        const cashVouchers = this.data.vouchers.filter(v => v.source === 'ADMIN_CASH');
        cashVouchers.forEach(v => {
            recordSale(Number(v.price) || 0, v.created_at);
        });

        const sortDesc = arr => arr.sort((a, b) => b.period.localeCompare(a.period));

        return {
            totalRevenue,
            todayRevenue,
            monthRevenue,
            yearRevenue,
            totalSold,
            todaySold,
            monthSold,
            yearSold,
            dailyBreakdown: sortDesc(Array.from(dailyMap.values())).slice(0, 31),
            monthlyBreakdown: sortDesc(Array.from(monthlyMap.values())).slice(0, 12),
            yearlyBreakdown: sortDesc(Array.from(yearlyMap.values())),
            totalVouchers: this.data.vouchers.length,
            activeVouchers: this.data.vouchers.filter(v => v.status === 'active').length,
            totalTransactions: this.data.transactions.length
        };
    }
}

const store = new Store();
module.exports = store;
