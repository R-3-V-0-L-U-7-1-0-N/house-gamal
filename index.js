require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');

const TIMEZONE = 'Africa/Cairo';
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
const PORT = Number(process.env.PORT) || 3000;
const WEBHOOK_BASE_URL = (process.env.WEBHOOK_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const WEBHOOK_SECRET = crypto
  .createHash('sha256')
  .update(BOT_TOKEN || 'secret')
  .digest('hex')
  .slice(0, 32);

// حماية اختيارية: قائمة Chat IDs المسموح لها باستخدام البوت (مفصولة بفاصلة)
const ALLOWED_CHAT_IDS = new Set(
  (process.env.ALLOWED_CHAT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

if (!BOT_TOKEN) {
  console.error('BOT_TOKEN is missing in environment variables');
  process.exit(1);
}

if (!DATABASE_URL) {
  console.error('DATABASE_URL is missing in environment variables');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
});

pool.on('error', (err) => {
  console.error('Unexpected idle PostgreSQL client error:', err.message);
});

const SESSION_TTL_MS = 15 * 60 * 1000;
const userSessions = new Map();

const processedUpdates = new Set();
const MAX_PROCESSED_UPDATES = 500;

const EDIT_PAGE_SIZE = 8;

let migrationDone = false;
let migrationInFlight = null;

const ACCOUNT_META = {
  cash: { label: 'كاش منزلي', icon: '💵' },
  bank: { label: 'حساب بنكي', icon: '🏦' },
  ewallet: { label: 'محفظة / إنستاباي', icon: '📱' },
  prev_savings: { label: 'مدخرات الشهور السابقة', icon: '🔐' },
};

const EXPENSE_TYPE_LABELS = {
  fixed_essential: 'أساسي ثابت',
  variable_essential: 'أساسي متغير',
  comfort_upgrade: 'تحسيني / كمالي',
  emergency: 'طوارئ',
  seasonal: 'موسمي',
};

const INCOME_PRESETS = [
  'راتب شهري',
  'عمل حر / إضافي',
  'مكافأة / حافز',
  'مساهمة أسرية',
];

const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '➕ تسجيل مصروف' }, { text: '💰 تسجيل دخل' }],
    [{ text: '🔄 تحويل بين الحسابات' }, { text: '✏️ تعديل مصروف' }],
    [{ text: '📊 ملخص الشهر' }, { text: '📅 مصروفات اليوم' }],
    [{ text: '💳 الأرصدة' }, { text: '📜 آخر العمليات' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

/* =========================================================
   ترقية قاعدة البيانات تلقائياً وبأمان (Self-Healing Migration v3.1)
   ========================================================= */

async function ensureMigrated() {
  if (migrationDone) return true;
  if (!migrationInFlight) {
    migrationInFlight = runMigrations().finally(() => {
      migrationInFlight = null;
    });
  }
  return migrationInFlight;
}

async function runMigrations() {
  try {
    // 1) إضافة الأعمدة الجديدة بشكل مستقل حتى لا تُلغى أبداً إذا تعثر إدراج بيانات لاحقاً
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS quick_items TEXT[] DEFAULT ARRAY[]::TEXT[]');
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS require_note BOOLEAN DEFAULT FALSE');
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE');
    await pool.query('UPDATE categories SET is_active = TRUE WHERE is_active IS NULL');

    // 2) تعطيل السورتات المجمّعة القديمة للفواتير في واجهة الاختيار فقط (دون حذفها حفاظاً على السجلات القديمة)
    await pool.query(
      `UPDATE categories
       SET is_active = FALSE
       WHERE category_name = 'الفواتير والمرافق والاتصالات'
         AND sort_name IN ('مرافق أساسية (كهرباء/غاز/مياه)', 'اتصالات وإنترنت منزلي')`
    );

    // 3) فحص بنية جدول categories ديناميكياً لتمرير أي أعمدة إضافية إجبارية (NOT NULL) تلقائياً
    const colInfoRes = await pool.query(
      `SELECT column_name, data_type, udt_name, is_nullable, column_default, is_identity
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'categories'`
    );

    const baseCols = new Set([
      'id',
      'category_name',
      'sort_name',
      'default_expense_type',
      'quick_items',
      'require_note',
      'is_active',
    ]);

    const extraRequiredCols = colInfoRes.rows.filter(
      (c) =>
        !baseCols.has(c.column_name) &&
        c.is_nullable === 'NO' &&
        !c.column_default &&
        c.is_identity !== 'YES'
    );

    // اكتشاف اسم العمود الفعلي لـ expense_type في حال اختلف
    const allColNames = new Set(colInfoRes.rows.map((c) => c.column_name));
    const hasDefaultExpType = allColNames.has('default_expense_type');

    const newBills = [
      ['bill_elec', 'الفواتير والمرافق والاتصالات', 'كهرباء', 'fixed_essential', ['شحن عداد كهرباء', 'فاتورة كهرباء شهرية'], false],
      ['bill_gas', 'الفواتير والمرافق والاتصالات', 'غاز', 'fixed_essential', ['فاتورة غاز طبيعي', 'أنبوبة بوتاجاز'], false],
      ['bill_water', 'الفواتير والمرافق والاتصالات', 'مياه', 'fixed_essential', ['فاتورة مياه', 'مياه شرب / قوارير'], false],
      ['bill_net', 'الفواتير والمرافق والاتصالات', 'إنترنت منزلي', 'fixed_essential', ['تجديد الإنترنت المنزلي', 'باقة إنترنت إضافية'], false],
      ['bill_mob', 'الفواتير والمرافق والاتصالات', 'موبايل واتصالات', 'fixed_essential', ['شحن / باقة موبايل', 'فاتورة تليفون أرضي'], false],
      ['bill_bldg', 'الفواتير والمرافق والاتصالات', 'خدمات وصيانة عمارة', 'fixed_essential', ['صيانة عمارة / أسانسير', 'نظافة / بواب'], false],
    ];

    for (let idx = 0; idx < newBills.length; idx++) {
      const [slug, catName, sortName, expType, quickItems, reqNote] = newBills[idx];
      try {
        const existsRes = await pool.query(
          'SELECT id FROM categories WHERE category_name = $1 AND sort_name = $2 LIMIT 1',
          [catName, sortName]
        );

        if (existsRes.rows.length === 0) {
          const cols = ['category_name', 'sort_name'];
          const vals = [catName, sortName];

          if (hasDefaultExpType) {
            cols.push('default_expense_type');
            vals.push(expType);
          }
          cols.push('quick_items', 'require_note', 'is_active');
          vals.push(quickItems, reqNote, true);

          for (const extra of extraRequiredCols) {
            cols.push(extra.column_name);
            const dt = (extra.data_type || '').toLowerCase();
            if (dt === 'array') {
              vals.push(quickItems);
            } else if (dt.includes('int') || dt === 'numeric' || dt === 'real' || dt === 'double precision') {
              vals.push(100 + idx);
            } else if (dt === 'boolean') {
              vals.push(true);
            } else if (dt === 'json' || dt === 'jsonb') {
              vals.push(JSON.stringify(quickItems));
            } else if (dt.includes('timestamp') || dt === 'date') {
              vals.push(new Date());
            } else {
              vals.push(extra.column_name.includes('code') || extra.column_name.includes('slug') ? slug : sortName);
            }
          }

          const quotedCols = cols.map((c) => '"' + c.split('"').join('') + '"').join(', ');
          const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(`INSERT INTO categories (${quotedCols}) VALUES (${placeholders})`, vals);
        } else {
          await pool.query(
            `UPDATE categories
             SET quick_items = CASE WHEN quick_items IS NULL OR cardinality(quick_items) = 0 THEN $2::text[] ELSE quick_items END,
                 require_note = $3,
                 is_active = TRUE
             WHERE id = $1`,
            [existsRes.rows[0].id, quickItems, reqNote]
          );
        }
      } catch (rowErr) {
        console.error(`Migration v3.1 row warning (${sortName}):`, rowErr.message);
      }
    }

    const sortConfigs = [
      ['خضار وفاكهة', ['خضار مشكل', 'فاكهة', 'طماطم وبطاطس', 'ورقيات وخضرة'], false],
      ['لحوم ودواجن وأسماك', ['فراخ / دواجن', 'لحمة بلدي / مفرومة', 'بانيه / شيش', 'سمك / مأكولات بحرية', 'كبدة / سجق'], false],
      ['ألبان وبيض ومخبوزات', ['عيش ومخبوزات', 'بيض', 'لبن / حليب', 'جبن ومنتجات ألبان', 'سمنة / زبدة'], false],
      ['بقالة وسلع جافة', ['أرز / مكرونة', 'زيت طعام', 'سكر / دقيق', 'صلصة وتوابل', 'بقالة ومقاضي شاملة'], false],
      ['مشروبات وسناكس منزلية', ['شاي / قهوة / نسكافيه', 'عصائر / مياه غازية', 'سناكس وحلويات', 'مكسرات / تسالي'], false],
      ['أكل جاهز ودليفري للبيت', ['وجبات غداء / عشاء', 'فطار جاهز', 'معجنات / بيتزا'], false],
      ['تنظيف الأطباق والمطبخ', ['صابون سائل مواعين', 'سلك وإسفنج', 'مزيل دهون'], false],
      ['غسيل الملابس', ['مسحوق غسيل', 'كلور ألوان / أبيض', 'منعم ملابس'], false],
      ['تنظيف الأرضيات والأسطح والحمام', ['منظف أرضيات / ديتول', 'منظف حمام', 'معطر جو'], false],
      ['ورقيات وأدوات استهلاكية', ['مناديل ورقية', 'أكياس قمامة / ثلاجة', 'فويل / استرتش'], false],
      ['الوقود', ['بنزين 92', 'بنزين 95', 'غاز سيارة'], false],
      ['الصيانة والدورية', ['تغيير زيت وفلتر', 'غسيل سيارة', 'كاوتش / بطارية', 'صيانة ميكانيكا / كهرباء'], true],
      ['سباكة', ['أدوات سباكة', 'مصنعية سباك'], true],
      ['كهرباء وإضاءة', ['لمبات إضاءة', 'مفاتيح / فيش', 'مصنعية كهربائي'], true],
      ['أجهزة منزلية', ['صيانة ثلاجة / غسالة', 'صيانة تكييف / سخان', 'قطع غيار أجهزة'], true],
      ['أدوية وإسعافات', ['أدوية روشتة', 'مسكنات ومستلزمات صيدلية'], true],
      ['كشوفات وتحاليل منزلية', ['كشف طبيب', 'تحاليل / أشعة'], true],
      ['متفرقات وطوارئ غير مصنفة', [], true],
    ];

    for (const [sortName, quickItems, reqNote] of sortConfigs) {
      await pool.query(
        `UPDATE categories
         SET quick_items = CASE WHEN quick_items IS NULL OR cardinality(quick_items) = 0 THEN $2::text[] ELSE quick_items END,
             require_note = $3
         WHERE sort_name = $1`,
        [sortName, quickItems, reqNote]
      );
    }

    migrationDone = true;
    console.log('Database migration v3.1 verified successfully.');
    return true;
  } catch (err) {
    console.error('Migration v3.1 failed:', err.message);
    return false;
  }
}

/* =========================================================
   دوال مساعدة (تنسيق، توقيت، جلسات، أرقام)
   ========================================================= */

function setSession(chatId, data) {
  userSessions.set(chatId, { ...data, updatedAt: Date.now() });
}

function getSession(chatId) {
  const s = userSessions.get(chatId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > SESSION_TTL_MS) {
    userSessions.delete(chatId);
    return null;
  }
  return s;
}

function clearSession(chatId) {
  userSessions.delete(chatId);
}

function formatMoney(value) {
  const num = Number(value || 0);
  return `${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ج.م`;
}

function formatExpenseType(type) {
  return EXPENSE_TYPE_LABELS[type] || type || 'غير محدد';
}

function accountLabel(code) {
  const meta = ACCOUNT_META[code];
  return meta ? `${meta.icon} ${meta.label}` : code;
}

function truncateText(text, maxLen = 28) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function normalizeNumerals(input) {
  if (!input) return '';
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  const persianDigits = '۰۱۲۳۴۵۶۷۸۹';
  return String(input)
    .replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(persianDigits.indexOf(d)))
    .replace(/[٫،]/g, '.');
}

function extractAmountAndNote(rawText) {
  const normalized = normalizeNumerals(rawText).trim();
  const match = normalized.match(/(\d+(?:\.\d+)?)/);
  if (!match) return { amount: null, note: normalized };
  const amount = parseFloat(match[1]);
  const note = normalized.replace(match[0], '').trim();
  return { amount, note };
}

function getCairoNowParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = Object.fromEntries(
    formatter.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
  );

  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    dayNum: parseInt(parts.day, 10),
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    monthKey: `${parts.year}-${parts.month}`,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    formattedNow: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

function getMonthKey(date = new Date()) {
  return getCairoNowParts(date).monthKey;
}

function getDateKey(date = new Date()) {
  return getCairoNowParts(date).dateKey;
}

function isAuthorized(chatId) {
  if (ALLOWED_CHAT_IDS.size === 0) return true;
  return ALLOWED_CHAT_IDS.has(String(chatId));
}

async function tgCall(method, payload = {}) {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
    if (method === 'editMessageText' && String(data.description || '').includes('message is not modified')) {
      return null;
    }
    throw new Error(`Telegram API error (${method}): ${data.description || JSON.stringify(data)}`);
  }
  return data.result;
}

// تعديل رسالة قائمة مع fallback آمن لإرسال رسالة جديدة إذا تعذر تعديل الرسالة القديمة
async function editOrSend(chatId, messageId, text, replyMarkup = undefined) {
  const extra = replyMarkup ? { reply_markup: replyMarkup } : {};
  if (messageId) {
    try {
      return await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...extra,
      });
    } catch (err) {
      const msg = String(err.message || '');
      if (msg.includes("message can't be edited") || msg.includes('message to edit not found')) {
        return tgCall('sendMessage', { chat_id: chatId, text, ...extra });
      }
      throw err;
    }
  }
  return tgCall('sendMessage', { chat_id: chatId, text, ...extra });
}

async function sendMessage(chatId, text, extra = {}) {
  return tgCall('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: MAIN_KEYBOARD,
    ...extra,
  });
}

async function setupBotCommands() {
  await tgCall('setMyCommands', {
    commands: [
      { command: 'new', description: 'تسجيل مصروف جديد بالأزرار التفصيلية' },
      { command: 'edit', description: 'تعديل أو إعادة تصنيف مصروف مسجل' },
      { command: 'income', description: 'تسجيل دخل جديد بالأزرار' },
      { command: 'transfer', description: 'تحويل بين الحسابات بالأزرار' },
      { command: 'summary', description: 'ملخص الشهر مع التفصيل (أو /summary 2026-12)' },
      { command: 'today', description: 'عرض مصروفات اليوم الحالي' },
      { command: 'balances', description: 'عرض أرصدة الحسابات والسيولة والمدخرات' },
      { command: 'history', description: 'عرض آخر 10 عمليات مسجلة' },
      { command: 'myid', description: 'عرض رقم المعرّف الخاص بك (لحماية البوت)' },
      { command: 'start', description: 'بدء التشغيل وعرض دليل الاستخدام' },
    ],
  });
}

function detectAccountCode(text, fallback = 'cash') {
  const t = (text || '').toLowerCase();
  if (t.includes('مدخرات') || t.includes('ادخار') || t.includes('savings') || t.includes('prev_savings')) return 'prev_savings';
  if (t.includes('بنك') || t.includes('فيزا') || t.includes('bank')) return 'bank';
  if (t.includes('محفظة') || t.includes('محفظه') || t.includes('انستاباي') || t.includes('إنستاباي') || t.includes('فودافون') || t.includes('wallet') || t.includes('ewallet')) return 'ewallet';
  if (t.includes('كاش') || t.includes('نقدي') || t.includes('cash')) return 'cash';
  return fallback;
}

function parseEntityId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return s;
  if (/^[0-9a-fA-F-]{8,36}$/.test(s)) return s;
  return null;
}

async function getSuggestedItemsForCategory(categoryId) {
  const [catRes, recentRes] = await Promise.all([
    pool.query(
      'SELECT id, category_name, sort_name, default_expense_type, COALESCE(quick_items, ARRAY[]::TEXT[]) AS quick_items, COALESCE(require_note, FALSE) AS require_note FROM categories WHERE id = $1',
      [categoryId]
    ),
    pool.query(
      `SELECT item_name, COUNT(*) AS freq, MAX(spent_at) AS last_used
       FROM expenses
       WHERE category_id = $1 AND item_name IS NOT NULL AND TRIM(item_name) <> ''
       GROUP BY item_name
       ORDER BY freq DESC, last_used DESC
       LIMIT 4`,
      [categoryId]
    ),
  ]);

  const cat = catRes.rows[0];
  if (!cat) return { cat: null, items: [] };

  const seen = new Set();
  const items = [];

  for (const r of recentRes.rows) {
    const clean = String(r.item_name || '').trim();
    if (clean && clean !== cat.sort_name && !seen.has(clean)) {
      seen.add(clean);
      items.push(clean);
    }
  }

  const preset = Array.isArray(cat.quick_items) ? cat.quick_items : [];
  for (const p of preset) {
    const clean = String(p || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      items.push(clean);
    }
  }

  return { cat, items: items.slice(0, 6) };
}

/* =========================================================
   1) معالج تسجيل المصروف التفاعلي بالأزرار (مستوى 3 ذكي)
   ========================================================= */

async function startInteractiveExpense(chatId) {
  clearSession(chatId);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: '🧾 تسجيل مصروف جديد\nالخطوة 1 — اختر الحساب الذي دفعت منه:',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '💵 كاش منزلي', callback_data: 'wiz_acc:cash' },
          { text: '🏦 حساب بنكي', callback_data: 'wiz_acc:bank' },
        ],
        [
          { text: '📱 محفظة / إنستاباي', callback_data: 'wiz_acc:ewallet' },
          { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
        ],
      ],
    },
  });
}

async function showCategorySelection(chatId, messageId, accCode) {
  const res = await pool.query(
    'SELECT DISTINCT category_name FROM categories WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY category_name'
  );
  const rows = res.rows;
  const keyboard = [];
  for (let i = 0; i < rows.length; i += 2) {
    const rowBtns = [{ text: rows[i].category_name, callback_data: `wiz_cat:${accCode}:${i}` }];
    if (rows[i + 1]) {
      rowBtns.push({ text: rows[i + 1].category_name, callback_data: `wiz_cat:${accCode}:${i + 1}` });
    }
    keyboard.push(rowBtns);
  }
  keyboard.push([{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]);

  await editOrSend(
    chatId,
    messageId,
    `الحساب: ${accountLabel(accCode)}\nالخطوة 2 — اختر الفئة الرئيسية للمصروف:`,
    { inline_keyboard: keyboard }
  );
}

async function showSortSelection(chatId, messageId, accCode, catIndex) {
  const catRes = await pool.query(
    'SELECT DISTINCT category_name FROM categories WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY category_name'
  );
  const chosenCat = catRes.rows[catIndex]?.category_name;
  if (!chosenCat) return;

  const sortRes = await pool.query(
    'SELECT id, sort_name FROM categories WHERE category_name = $1 AND COALESCE(is_active, TRUE) = TRUE ORDER BY id',
    [chosenCat]
  );

  const keyboard = [];
  for (let i = 0; i < sortRes.rows.length; i += 2) {
    const rowBtns = [
      { text: sortRes.rows[i].sort_name, callback_data: `wiz_sort:${accCode}:${sortRes.rows[i].id}` },
    ];
    if (sortRes.rows[i + 1]) {
      rowBtns.push({
        text: sortRes.rows[i + 1].sort_name,
        callback_data: `wiz_sort:${accCode}:${sortRes.rows[i + 1].id}`,
      });
    }
    keyboard.push(rowBtns);
  }
  keyboard.push([
    { text: '⬅️ رجوع للفئات', callback_data: `wiz_acc:${accCode}` },
    { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
  ]);

  await editOrSend(
    chatId,
    messageId,
    `الحساب: ${accountLabel(accCode)}\nالفئة: ${chosenCat}\nاختر البند التفصيلي:`,
    { inline_keyboard: keyboard }
  );
}

async function showQuickItemOrAmountPrompt(chatId, messageId, accCode, categoryId) {
  const { cat, items } = await getSuggestedItemsForCategory(categoryId);
  if (!cat) return;

  if (items.length > 0) {
    const keyboard = [];
    for (let i = 0; i < items.length; i += 2) {
      const row = [{ text: truncateText(items[i], 26), callback_data: `wiz_item:${accCode}:${cat.id}:${i}` }];
      if (items[i + 1]) {
        row.push({ text: truncateText(items[i + 1], 26), callback_data: `wiz_item:${accCode}:${cat.id}:${i + 1}` });
      }
      keyboard.push(row);
    }
    keyboard.push([
      { text: '✍️ صنف آخر (كتابة يدوية)', callback_data: `wiz_item:${accCode}:${cat.id}:custom` },
    ]);
    keyboard.push([
      { text: '⬅️ رجوع للفئات', callback_data: `wiz_acc:${accCode}` },
      { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
    ]);

    await editOrSend(
      chatId,
      messageId,
      [
        `الحساب: ${accountLabel(accCode)}`,
        `البند: ${cat.category_name} -> ${cat.sort_name}`,
        '',
        'الخطوة 3 — اختر الصنف التفصيلي أو اضغط «صنف آخر»:',
      ].join('\n'),
      { inline_keyboard: keyboard }
    );
    return;
  }

  await promptExpenseAmount(chatId, messageId, accCode, cat, null);
}

async function promptExpenseAmount(chatId, messageId, accCode, cat, selectedItem) {
  const requireNote = !selectedItem && Boolean(cat.require_note);

  setSession(chatId, {
    step: 'WAIT_EXPENSE_AMOUNT',
    accCode,
    categoryId: cat.id,
    categoryName: cat.category_name,
    sortName: cat.sort_name,
    selectedItem: selectedItem || null,
    requireNote,
  });

  const lines = [
    `الحساب: ${accountLabel(accCode)}`,
    `البند: ${cat.category_name} -> ${cat.sort_name}`,
  ];
  if (selectedItem) {
    lines.push(`الصنف: ${selectedItem}`);
    lines.push('', 'الخطوة الأخيرة — اكتب المبلغ بالأرقام الآن (ويمكنك إضافة ملاحظة اختيارية، مثل: 250 أو 250 شهر ديسمبر):');
  } else if (requireNote) {
    lines.push('', '⚠️ هذا البند يتطلب وصفاً واضحاً حتى لا تبقى العملية مجهولة.');
    lines.push('اكتب المبلغ وبجانبه وصف الصنف الآن (مثال: 350 تغيير خلاط المطبخ):');
  } else {
    lines.push('', 'الخطوة الأخيرة — اكتب المبلغ بالأرقام الآن (ومعاه اسم الصنف اختيارياً، مثل: 150 أو 150 طماطم وخيار):');
  }

  await editOrSend(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
  });
}

/* =========================================================
   2) تعديل وإعادة تصنيف المصروفات المسجلة بالفعل (Edit Wizard)
   ========================================================= */

async function showEditableExpensesList(chatId, page = 0, editMessageId = null) {
  const safePage = Math.max(0, Number(page) || 0);
  const offset = safePage * EDIT_PAGE_SIZE;

  const res = await pool.query(
    `SELECT e.id, e.amount, e.item_name, e.spent_at, c.sort_name, a.code AS acc_code
     FROM expenses e
     JOIN categories c ON c.id = e.category_id
     JOIN accounts a ON a.id = e.account_id
     ORDER BY e.spent_at DESC, e.id DESC
     LIMIT $1 OFFSET $2`,
    [EDIT_PAGE_SIZE + 1, offset]
  );

  const hasNext = res.rows.length > EDIT_PAGE_SIZE;
  const rows = res.rows.slice(0, EDIT_PAGE_SIZE);

  if (rows.length === 0) {
    const emptyText = safePage === 0
      ? '✏️ لا توجد مصروفات مسجلة حتى الآن لتعديلها.'
      : 'لا توجد مصروفات أقدم في هذه الصفحة.';
    await editOrSend(chatId, editMessageId, emptyText);
    return;
  }

  const keyboard = rows.map((r) => {
    const d = getDateKey(new Date(r.spent_at)).slice(5);
    const label = `${d} | ${Number(r.amount).toFixed(0)} ج.م — ${truncateText(r.item_name, 22)} (${truncateText(r.sort_name, 14)})`;
    return [{ text: label, callback_data: `ed_open:${r.id}` }];
  });

  const navRow = [];
  if (safePage > 0) navRow.push({ text: '⬅️ الأحدث', callback_data: `ed_list:${safePage - 1}` });
  if (hasNext) navRow.push({ text: 'الأقدم ➡️', callback_data: `ed_list:${safePage + 1}` });
  if (navRow.length > 0) keyboard.push(navRow);
  keyboard.push([{ text: '❌ إغلاق', callback_data: 'wiz_cancel' }]);

  const text = `✏️ اختر المصروف الذي تريد تعديله أو إعادة تصنيفه (صفحة ${safePage + 1}):`;
  await editOrSend(chatId, editMessageId, text, { inline_keyboard: keyboard });
}

async function fetchExpenseDetail(expId) {
  const res = await pool.query(
    `SELECT e.id, e.amount, e.item_name, e.expense_type, e.month_key, e.spent_at, e.category_id, e.account_id,
            c.category_name, c.sort_name, COALESCE(c.is_active, TRUE) AS cat_is_active,
            a.code AS acc_code, a.name AS acc_name
     FROM expenses e
     JOIN categories c ON c.id = e.category_id
     JOIN accounts a ON a.id = e.account_id
     WHERE e.id = $1`,
    [expId]
  );
  return res.rows[0] || null;
}

async function showExpenseEditCard(chatId, expId, editMessageId = null, statusBanner = null) {
  const exp = await fetchExpenseDetail(expId);
  if (!exp) {
    await editOrSend(chatId, editMessageId, 'هذا المصروف غير موجود أو تم حذفه مسبقاً.');
    return;
  }

  const d = getDateKey(new Date(exp.spent_at));
  const lines = [];
  if (statusBanner) lines.push(statusBanner, '');
  lines.push(
    `✏️ تفاصيل المصروف (#${exp.id}) — تاريخ ${d}:`,
    `• المبلغ: ${formatMoney(exp.amount)}`,
    `• الصنف / الوصف: ${exp.item_name}`,
    `• التصنيف: ${exp.category_name} -> ${exp.sort_name}${exp.cat_is_active ? '' : ' (بند قديم — يُنصح بإعادة تصنيفه)'}`,
    `• النوع: ${formatExpenseType(exp.expense_type)}`,
    `• الحساب: ${accountLabel(exp.acc_code)}`,
    '',
    'اختر ما تريد تعديله:'
  );

  const replyMarkup = {
    inline_keyboard: [
      [
        { text: '🏷️ تغيير الفئة / البند', callback_data: `ed_cat:${exp.id}` },
        { text: '📝 تعديل اسم الصنف', callback_data: `ed_item:${exp.id}` },
      ],
      [
        { text: '💵 تعديل المبلغ', callback_data: `ed_amt:${exp.id}` },
        { text: '💳 تغيير الحساب', callback_data: `ed_acc:${exp.id}` },
      ],
      [
        { text: '🗑️ حذف وإرجاع الرصيد', callback_data: `undo_exp:${exp.id}` },
      ],
      [
        { text: '⬅️ قائمة المصروفات', callback_data: 'ed_list:0' },
        { text: '✅ إنهاء', callback_data: 'ed_done' },
      ],
    ],
  };

  await editOrSend(chatId, editMessageId, lines.join('\n'), replyMarkup);
}

async function showEditCategoryPicker(chatId, messageId, expId) {
  const res = await pool.query(
    'SELECT DISTINCT category_name FROM categories WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY category_name'
  );
  const rows = res.rows;
  const keyboard = [];
  for (let i = 0; i < rows.length; i += 2) {
    const row = [{ text: rows[i].category_name, callback_data: `ed_cidx:${expId}:${i}` }];
    if (rows[i + 1]) {
      row.push({ text: rows[i + 1].category_name, callback_data: `ed_cidx:${expId}:${i + 1}` });
    }
    keyboard.push(row);
  }
  keyboard.push([{ text: '⬅️ رجوع لبطاقة المصروف', callback_data: `ed_open:${expId}` }]);

  await editOrSend(
    chatId,
    messageId,
    `🏷️ تعديل تصنيف المصروف (#${expId}) — اختر الفئة الرئيسية الجديدة:`,
    { inline_keyboard: keyboard }
  );
}

async function showEditSortPicker(chatId, messageId, expId, catIdx) {
  const catRes = await pool.query(
    'SELECT DISTINCT category_name FROM categories WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY category_name'
  );
  const chosenCat = catRes.rows[catIdx]?.category_name;
  if (!chosenCat) return;

  const sortRes = await pool.query(
    'SELECT id, sort_name FROM categories WHERE category_name = $1 AND COALESCE(is_active, TRUE) = TRUE ORDER BY id',
    [chosenCat]
  );

  const keyboard = [];
  for (let i = 0; i < sortRes.rows.length; i += 2) {
    const row = [{ text: sortRes.rows[i].sort_name, callback_data: `ed_sort:${expId}:${sortRes.rows[i].id}` }];
    if (sortRes.rows[i + 1]) {
      row.push({ text: sortRes.rows[i + 1].sort_name, callback_data: `ed_sort:${expId}:${sortRes.rows[i + 1].id}` });
    }
    keyboard.push(row);
  }
  keyboard.push([
    { text: '⬅️ رجوع للفئات', callback_data: `ed_cat:${expId}` },
    { text: '⬅️ البطاقة', callback_data: `ed_open:${expId}` },
  ]);

  await editOrSend(
    chatId,
    messageId,
    `🏷️ الفئة الجديدة: ${chosenCat}\nاختر البند التفصيلي:`,
    { inline_keyboard: keyboard }
  );
}

async function showEditItemPicker(chatId, messageId, expId) {
  const exp = await fetchExpenseDetail(expId);
  if (!exp) return;

  const { items } = await getSuggestedItemsForCategory(exp.category_id);

  const keyboard = [];
  for (let i = 0; i < items.length; i += 2) {
    const row = [{ text: truncateText(items[i], 26), callback_data: `ed_ipick:${expId}:${i}` }];
    if (items[i + 1]) {
      row.push({ text: truncateText(items[i + 1], 26), callback_data: `ed_ipick:${expId}:${i + 1}` });
    }
    keyboard.push(row);
  }
  keyboard.push([
    { text: '✍️ كتابة وصف جديد يدوياً', callback_data: `ed_iman:${expId}` },
  ]);
  keyboard.push([
    { text: '✅ إبقاء الاسم الحالي', callback_data: `ed_open:${expId}` },
  ]);

  await editOrSend(
    chatId,
    messageId,
    [
      `📝 تعديل اسم الصنف للمصروف (#${expId})`,
      `• البند الحالي: ${exp.category_name} -> ${exp.sort_name}`,
      `• الاسم الحالي: ${exp.item_name}`,
      '',
      'اختر صنفاً سريعاً أو اضغط للكتابة اليدوية:',
    ].join('\n'),
    { inline_keyboard: keyboard }
  );
}

async function showEditAccountPicker(chatId, messageId, expId) {
  const exp = await fetchExpenseDetail(expId);
  if (!exp) return;

  await editOrSend(
    chatId,
    messageId,
    `💳 تغيير حساب المصروف (#${expId} — ${formatMoney(exp.amount)})\nالحساب الحالي: ${accountLabel(exp.acc_code)}\nاختر الحساب الصحيح:`,
    {
      inline_keyboard: [
        [
          { text: '💵 كاش منزلي', callback_data: `ed_accset:${expId}:cash` },
          { text: '🏦 حساب بنكي', callback_data: `ed_accset:${expId}:bank` },
        ],
        [
          { text: '📱 محفظة / إنستاباي', callback_data: `ed_accset:${expId}:ewallet` },
          { text: '⬅️ رجوع', callback_data: `ed_open:${expId}` },
        ],
      ],
    }
  );
}

async function applyExpenseCategoryChange(chatId, messageId, expId, newCategoryId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const expRes = await client.query('SELECT id, amount, item_name FROM expenses WHERE id = $1 FOR UPDATE', [expId]);
    const catRes = await client.query(
      'SELECT id, category_name, sort_name, default_expense_type FROM categories WHERE id = $1',
      [newCategoryId]
    );
    if (expRes.rows.length === 0 || catRes.rows.length === 0) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'تعذر العثور على المصروف أو البند المحدد.');
      return;
    }

    const exp = expRes.rows[0];
    const cat = catRes.rows[0];
    const isLeak = Number(exp.amount) < 150 && cat.default_expense_type === 'comfort_upgrade';

    await client.query(
      'UPDATE expenses SET category_id = $1, expense_type = $2, is_leak_candidate = $3 WHERE id = $4',
      [cat.id, cat.default_expense_type, isLeak, exp.id]
    );

    await client.query('COMMIT');

    const { items } = await getSuggestedItemsForCategory(cat.id);
    if (items.length > 0) {
      const keyboard = [];
      for (let i = 0; i < items.length; i += 2) {
        const row = [{ text: truncateText(items[i], 26), callback_data: `ed_ipick:${expId}:${i}` }];
        if (items[i + 1]) {
          row.push({ text: truncateText(items[i + 1], 26), callback_data: `ed_ipick:${expId}:${i + 1}` });
        }
        keyboard.push(row);
      }
      keyboard.push([
        { text: '✍️ كتابة اسم جديد', callback_data: `ed_iman:${expId}` },
        { text: '✅ إبقاء الاسم الحالي', callback_data: `ed_open:${expId}` },
      ]);

      await editOrSend(
        chatId,
        messageId,
        [
          `✅ تم نقل المصروف (#${expId}) إلى: ${cat.category_name} -> ${cat.sort_name}`,
          `الاسم الحالي: ${exp.item_name}`,
          '',
          'هل تريد أيضاً تحديث اسم الصنف؟',
        ].join('\n'),
        { inline_keyboard: keyboard }
      );
    } else {
      await showExpenseEditCard(
        chatId,
        expId,
        messageId,
        `✅ تم تحديث التصنيف إلى: ${cat.category_name} -> ${cat.sort_name}`
      );
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('applyExpenseCategoryChange error:', err);
    await sendMessage(chatId, 'حدث خطأ أثناء تحديث التصنيف.');
  } finally {
    client.release();
  }
}

async function applyExpenseItemChange(chatId, messageId, expId, newItemName) {
  const clean = String(newItemName || '').trim();
  if (!clean) {
    await sendMessage(chatId, 'يرجى كتابة اسم واضح للصنف.');
    return;
  }

  const res = await pool.query(
    'UPDATE expenses SET item_name = $1 WHERE id = $2 RETURNING id',
    [clean, expId]
  );
  if (res.rows.length === 0) {
    await sendMessage(chatId, 'المصروف غير موجود.');
    return;
  }
  await showExpenseEditCard(chatId, expId, messageId, `✅ تم تحديث اسم الصنف إلى: ${clean}`);
}

async function applyExpenseAmountChange(chatId, expId, newAmount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const expRes = await client.query(
      'SELECT id, account_id, amount, expense_type FROM expenses WHERE id = $1 FOR UPDATE',
      [expId]
    );
    if (expRes.rows.length === 0) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'المصروف غير موجود أو تم حذفه.');
      return;
    }

    const exp = expRes.rows[0];
    const oldAmount = Number(exp.amount);
    const diff = newAmount - oldAmount;

    await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [exp.account_id]);
    await client.query(
      'UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2',
      [diff, exp.account_id]
    );

    const isLeak = newAmount < 150 && exp.expense_type === 'comfort_upgrade';
    await client.query(
      'UPDATE expenses SET amount = $1, is_leak_candidate = $2 WHERE id = $3',
      [newAmount, isLeak, exp.id]
    );

    await client.query('COMMIT');
    await showExpenseEditCard(
      chatId,
      exp.id,
      null,
      `✅ تم تعديل المبلغ من ${formatMoney(oldAmount)} إلى ${formatMoney(newAmount)} وتحديث رصيد الحساب تلقائياً.`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('applyExpenseAmountChange error:', err);
    await sendMessage(chatId, 'حدث خطأ أثناء تعديل المبلغ؛ لم تتغير الأرصدة.');
  } finally {
    client.release();
  }
}

async function applyExpenseAccountChange(chatId, messageId, expId, newAccCode) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const expRes = await client.query(
      'SELECT id, account_id, amount FROM expenses WHERE id = $1 FOR UPDATE',
      [expId]
    );
    if (expRes.rows.length === 0) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'المصروف غير موجود.');
      return;
    }

    const exp = expRes.rows[0];
    const newAccRes = await client.query('SELECT id, name FROM accounts WHERE code = $1', [newAccCode]);
    const newAcc = newAccRes.rows[0];
    if (!newAcc) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'الحساب المحدد غير موجود.');
      return;
    }

    if (String(newAcc.id) === String(exp.account_id)) {
      await client.query('ROLLBACK');
      await showExpenseEditCard(chatId, exp.id, messageId, 'الحساب المختار هو نفس الحساب الحالي.');
      return;
    }

    await client.query('SELECT id FROM accounts WHERE id IN ($1, $2) ORDER BY id FOR UPDATE', [
      exp.account_id,
      newAcc.id,
    ]);

    await client.query('UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2', [exp.amount, exp.account_id]);
    await client.query('UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2', [exp.amount, newAcc.id]);
    await client.query('UPDATE expenses SET account_id = $1 WHERE id = $2', [newAcc.id, exp.id]);

    await client.query('COMMIT');
    await showExpenseEditCard(
      chatId,
      exp.id,
      messageId,
      `✅ تم نقل المصروف إلى حساب: ${newAcc.name} وتسوية رصيد الحسابين.`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('applyExpenseAccountChange error:', err);
    await sendMessage(chatId, 'حدث خطأ أثناء تغيير الحساب؛ لم تتغير الأرصدة.');
  } finally {
    client.release();
  }
}

/* =========================================================
   3) معالج تسجيل الدخل والتحويل بالأزرار
   ========================================================= */

async function startInteractiveIncome(chatId) {
  clearSession(chatId);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: '💰 تسجيل دخل جديد\nالخطوة 1 من 3 — اختر الحساب الذي استقبلت عليه الدخل:',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '💵 كاش منزلي', callback_data: 'inc_acc:cash' },
          { text: '🏦 حساب بنكي', callback_data: 'inc_acc:bank' },
        ],
        [
          { text: '📱 محفظة / إنستاباي', callback_data: 'inc_acc:ewallet' },
          { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
        ],
      ],
    },
  });
}

async function showIncomeSourceSelection(chatId, messageId, accCode) {
  const keyboard = [];
  for (let i = 0; i < INCOME_PRESETS.length; i += 2) {
    const row = [{ text: INCOME_PRESETS[i], callback_data: `inc_src:${accCode}:${i}` }];
    if (INCOME_PRESETS[i + 1]) {
      row.push({ text: INCOME_PRESETS[i + 1], callback_data: `inc_src:${accCode}:${i + 1}` });
    }
    keyboard.push(row);
  }
  keyboard.push([
    { text: '✍️ مصدر آخر (يدوي)', callback_data: `inc_src:${accCode}:custom` },
    { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
  ]);

  await editOrSend(
    chatId,
    messageId,
    `الحساب: ${accountLabel(accCode)}\nالخطوة 2 من 3 — اختر مصدر الدخل:`,
    { inline_keyboard: keyboard }
  );
}

async function startInteractiveTransfer(chatId) {
  clearSession(chatId);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: '🔄 تحويل بين الحسابات\nالخطوة 1 من 3 — اختر الحساب الذي ستسحب/تحوّل منه:',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '💵 كاش منزلي', callback_data: 'tr_from:cash' },
          { text: '🏦 حساب بنكي', callback_data: 'tr_from:bank' },
        ],
        [
          { text: '📱 محفظة / إنستاباي', callback_data: 'tr_from:ewallet' },
          { text: '🔐 مدخرات الشهور السابقة', callback_data: 'tr_from:prev_savings' },
        ],
        [{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }],
      ],
    },
  });
}

async function showTransferToSelection(chatId, messageId, fromCode) {
  const allCodes = ['cash', 'bank', 'ewallet', 'prev_savings'].filter((c) => c !== fromCode);
  const keyboard = [];
  for (let i = 0; i < allCodes.length; i += 2) {
    const row = [{ text: accountLabel(allCodes[i]), callback_data: `tr_to:${fromCode}:${allCodes[i]}` }];
    if (allCodes[i + 1]) {
      row.push({ text: accountLabel(allCodes[i + 1]), callback_data: `tr_to:${fromCode}:${allCodes[i + 1]}` });
    }
    keyboard.push(row);
  }
  keyboard.push([{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]);

  await editOrSend(
    chatId,
    messageId,
    `من حساب: ${accountLabel(fromCode)}\nالخطوة 2 من 3 — اختر الحساب المستقبِل للتحويل:`,
    { inline_keyboard: keyboard }
  );
}

/* =========================================================
   عمليات الحفظ المحاسبية (ACID Transactions)
   ========================================================= */

async function saveExpenseTransaction({ chatId, accCode, categoryId, amount, itemName, rawMessage }) {
  const nowParts = getCairoNowParts();
  const monthKey = nowParts.monthKey;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const accRes = await client.query(
      'SELECT id, code, name, current_balance FROM accounts WHERE code = $1 FOR UPDATE',
      [accCode]
    );
    const acc = accRes.rows[0];

    const catRes = await client.query(
      'SELECT id, category_name, sort_name, default_expense_type FROM categories WHERE id = $1',
      [categoryId]
    );
    const cat = catRes.rows[0];

    if (!acc || !cat) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'تعذر العثور على الحساب أو البند المطلوب في قاعدة البيانات.');
      return;
    }

    const finalItem = (itemName || '').trim() || cat.sort_name;
    const isLeak = amount < 150 && cat.default_expense_type === 'comfort_upgrade';

    const insRes = await client.query(
      `INSERT INTO expenses (account_id, category_id, item_name, expense_type, amount, is_leak_candidate, raw_message, month_key, spent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       RETURNING id`,
      [acc.id, cat.id, finalItem, cat.default_expense_type, amount, isLeak, rawMessage, monthKey]
    );
    const expId = insRes.rows[0].id;

    const upd = await client.query(
      'UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2 RETURNING current_balance',
      [amount, acc.id]
    );
    const newBalance = Number(upd.rows[0].current_balance);

    await client.query('COMMIT');

    const lines = [
      `✅ تم حفظ المصروف (#${expId}): ${formatMoney(amount)} (${nowParts.dateKey})`,
      `• الصنف: ${finalItem}`,
      `• التصنيف: ${cat.category_name} -> ${cat.sort_name}`,
      `• النوع: ${formatExpenseType(cat.default_expense_type)}`,
      `• الحساب: ${acc.name} (المتبقي: ${formatMoney(newBalance)})`,
    ];

    if (isLeak) {
      lines.push('⚠️ ملاحظة: مصنف كمرشح تسريب مالي صغير (كمالي < 150 ج.م).');
    }
    if (newBalance < 0) {
      lines.push('🚨 تنبيه: رصيد هذا الحساب أصبح بالسالب؛ راجع المبلغ أو سجّل الدخل/التحويل المقابل.');
    }

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✏️ تعديل / إعادة تصنيف', callback_data: `ed_open:${expId}` },
            { text: '❌ إلغاء العملية', callback_data: `undo_exp:${expId}` },
          ],
        ],
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    await sendMessage(chatId, 'حدث خطأ أثناء حفظ المصروف؛ لم يتم تعديل الأرصدة.');
  } finally {
    client.release();
  }
}

async function saveIncomeTransaction({ chatId, accCode, amount, sourceName }) {
  const nowParts = getCairoNowParts();
  const monthKey = nowParts.monthKey;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const accRes = await client.query(
      'SELECT id, name FROM accounts WHERE code = $1 FOR UPDATE',
      [accCode]
    );
    const acc = accRes.rows[0];
    if (!acc) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'الحساب المحدد غير موجود.');
      return;
    }

    const finalSource = (sourceName || '').trim() || 'دخل منزل';
    const insRes = await client.query(
      'INSERT INTO income_entries (account_id, source_name, amount, month_key, received_at) VALUES ($1, $2, $3, $4, NOW()) RETURNING id',
      [acc.id, finalSource, amount, monthKey]
    );
    const incId = insRes.rows[0].id;

    const upd = await client.query(
      'UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2 RETURNING current_balance',
      [amount, acc.id]
    );

    await client.query('COMMIT');

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: [
        `✅ تم تسجيل دخل: ${formatMoney(amount)} (${nowParts.dateKey})`,
        `• المصدر: ${finalSource}`,
        `• الحساب: ${acc.name}`,
        `• الرصيد الجديد: ${formatMoney(upd.rows[0].current_balance)}`,
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [
          [{ text: '❌ إلغاء هذا الدخل', callback_data: `undo_inc:${incId}` }],
        ],
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    await sendMessage(chatId, 'حدث خطأ أثناء تسجيل الدخل؛ لم يتم تعديل الأرصدة.');
  } finally {
    client.release();
  }
}

async function saveTransferTransaction({ chatId, fromCode, toCode, amount, reason }) {
  const nowParts = getCairoNowParts();
  const monthKey = nowParts.monthKey;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const accs = await client.query(
      'SELECT id, code, name, current_balance FROM accounts WHERE code IN ($1, $2) ORDER BY id FOR UPDATE',
      [fromCode, toCode]
    );
    const fromAcc = accs.rows.find((a) => a.code === fromCode);
    const toAcc = accs.rows.find((a) => a.code === toCode);

    if (!fromAcc || !toAcc || String(fromAcc.id) === String(toAcc.id)) {
      await client.query('ROLLBACK');
      await sendMessage(chatId, 'تأكد من تحديد حساب مصدر وحساب وجهة مختلفين.');
      return;
    }

    if (Number(fromAcc.current_balance) < amount) {
      await client.query('ROLLBACK');
      await sendMessage(
        chatId,
        `رصيد ${fromAcc.name} (${formatMoney(fromAcc.current_balance)}) غير كافٍ لإتمام التحويل.`
      );
      return;
    }

    const finalReason = (reason || '').trim() || `تحويل من ${fromAcc.name} إلى ${toAcc.name}`;
    const insRes = await client.query(
      'INSERT INTO transfers (from_account_id, to_account_id, amount, transfer_reason, month_key, transferred_at) VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING id',
      [fromAcc.id, toAcc.id, amount, finalReason, monthKey]
    );
    const trId = insRes.rows[0].id;

    const updFrom = await client.query(
      'UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2 RETURNING current_balance',
      [amount, fromAcc.id]
    );
    const updTo = await client.query(
      'UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2 RETURNING current_balance',
      [amount, toAcc.id]
    );

    await client.query('COMMIT');

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: [
        `✅ تم تسجيل التحويل: ${formatMoney(amount)} (${nowParts.dateKey})`,
        `• من: ${fromAcc.name} (المتبقي: ${formatMoney(updFrom.rows[0].current_balance)})`,
        `• إلى: ${toAcc.name} (الجديد: ${formatMoney(updTo.rows[0].current_balance)})`,
        `• السبب: ${finalReason}`,
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [
          [{ text: '❌ إلغاء هذا التحويل', callback_data: `undo_tr:${trId}` }],
        ],
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    await sendMessage(chatId, 'حدث خطأ أثناء تنفيذ التحويل؛ لم يتم تعديل الأرصدة.');
  } finally {
    client.release();
  }
}

/* =========================================================
   التقارير والأرصدة وتفصيل الفئات
   ========================================================= */

async function sendHelp(chatId) {
  const now = getCairoNowParts();
  await sendMessage(
    chatId,
    [
      '🏠 نظام إدارة مصاريف المنزل (النسخة التفصيلية v3.1)',
      `التاريخ: ${now.dateKey} | الشهر المحاسبي: ${now.monthKey} (توقيت القاهرة)`,
      '',
      'الأزرار الرئيسية:',
      '• ➕ تسجيل مصروف: تختار الحساب ← الفئة ← البند التفصيلي (كهرباء/غاز/مياه/فراخ...) ← الصنف ← المبلغ.',
      '• ✏️ تعديل مصروف: تعديل التصنيف أو الاسم أو المبلغ أو الحساب لأي مصروف مسجل مسبقاً.',
      '• 💰 تسجيل دخل / 🔄 تحويل بين الحسابات: معالج أزرار كامل مع زر إلغاء.',
      '• 📊 ملخص الشهر: عرض الدخل والمصروف والفائض + زر «🔍 تفصيل الفئات» لكشف كل بند على حدة.',
      '• 📜 آخر العمليات: مراجعة آخر 10 حركات مالية.',
    ].join('\n')
  );
}

async function sendBalances(chatId) {
  const res = await pool.query(
    'SELECT code, name, current_balance, include_in_monthly_spend FROM accounts ORDER BY id'
  );
  let operationalTotal = 0;
  let savingsTotal = 0;

  const lines = res.rows.map((a) => {
    const bal = Number(a.current_balance);
    if (a.include_in_monthly_spend) operationalTotal += bal;
    else savingsTotal += bal;
    const icon = ACCOUNT_META[a.code]?.icon || '•';
    return `${icon} ${a.name}: ${formatMoney(bal)}`;
  });

  await sendMessage(
    chatId,
    [
      '💳 أرصدة حسابات المنزل:',
      ...lines,
      '──────────',
      `• إجمالي السيولة التشغيلية: ${formatMoney(operationalTotal)}`,
      `• الإجمالي الكلي (شامل المدخرات): ${formatMoney(operationalTotal + savingsTotal)}`,
    ].join('\n')
  );
}

async function sendToday(chatId) {
  const todayKey = getDateKey();
  const res = await pool.query(
    `SELECT e.id, e.amount, e.item_name, c.sort_name, a.name AS account_name
     FROM expenses e
     JOIN categories c ON c.id = e.category_id
     JOIN accounts a ON a.id = e.account_id
     WHERE (e.spent_at AT TIME ZONE 'Africa/Cairo')::date = $1::date
     ORDER BY e.id ASC`,
    [todayKey]
  );

  if (res.rows.length === 0) {
    await sendMessage(chatId, `📅 اليوم (${todayKey}): لا توجد مصروفات مسجلة حتى الآن.`);
    return;
  }

  const total = res.rows.reduce((sum, r) => sum + Number(r.amount), 0);
  const lines = res.rows.map(
    (r) => `• ${formatMoney(r.amount)} — ${r.item_name} (${r.sort_name} / ${r.account_name})`
  );

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `📅 مصروفات يوم ${todayKey} (${res.rows.length} عمليات):\n${lines.join('\n')}\n──────────\nالإجمالي: ${formatMoney(total)}`,
    reply_markup: {
      inline_keyboard: [[{ text: '✏️ تعديل / إعادة تصنيف مصروف', callback_data: 'ed_list:0' }]],
    },
  });
}

async function sendSummary(chatId, requestedMonthKey = null) {
  const nowParts = getCairoNowParts();
  const monthKey = requestedMonthKey || nowParts.monthKey;
  const isCurrentMonth = monthKey === nowParts.monthKey;

  const [incRes, expRes, trRes, topCatRes, leakRes, accRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(i.amount), 0) AS total_income, COUNT(*) AS inc_count
       FROM income_entries i
       JOIN accounts a ON a.id = i.account_id
       WHERE i.month_key = $1 AND a.include_in_monthly_spend = TRUE`,
      [monthKey]
    ),
    pool.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS total_expenses, COUNT(*) AS exp_count
       FROM expenses e
       WHERE e.month_key = $1`,
      [monthKey]
    ),
    pool.query(
      `SELECT COALESCE(SUM(t.amount), 0) AS total_transfers, COUNT(*) AS tr_count
       FROM transfers t
       WHERE t.month_key = $1`,
      [monthKey]
    ),
    pool.query(
      `SELECT c.category_name, SUM(e.amount) AS cat_total
       FROM expenses e
       JOIN categories c ON c.id = e.category_id
       WHERE e.month_key = $1
       GROUP BY c.category_name
       ORDER BY cat_total DESC
       LIMIT 4`,
      [monthKey]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS leak_total, COUNT(*) AS leak_count
       FROM expenses
       WHERE month_key = $1 AND is_leak_candidate = TRUE`,
      [monthKey]
    ),
    pool.query('SELECT code, name, current_balance, include_in_monthly_spend FROM accounts ORDER BY id'),
  ]);

  const totalIncome = Number(incRes.rows[0].total_income);
  const incCount = Number(incRes.rows[0].inc_count);
  const totalExpenses = Number(expRes.rows[0].total_expenses);
  const expCount = Number(expRes.rows[0].exp_count);
  const totalTransfers = Number(trRes.rows[0].total_transfers);
  const trCount = Number(trRes.rows[0].tr_count);
  const leakTotal = Number(leakRes.rows[0].leak_total);
  const leakCount = Number(leakRes.rows[0].leak_count);

  const netSurplus = totalIncome - totalExpenses;
  const savingsRate = totalIncome > 0 ? ((netSurplus / totalIncome) * 100).toFixed(1) : '0.0';
  const dailyAvg = isCurrentMonth && nowParts.dayNum > 0 ? totalExpenses / nowParts.dayNum : null;

  const lines = [
    `📊 ملخص شهر ${monthKey} (بتوقيت القاهرة):`,
    `• إجمالي الدخل التشغيلي (${incCount}): ${formatMoney(totalIncome)}`,
    `• إجمالي مصروفات المنزل (${expCount}): ${formatMoney(totalExpenses)}`,
    `• صافي الفائض/العجز: ${formatMoney(netSurplus)} (نسبة الادخار: ${savingsRate}%)`,
  ];

  if (dailyAvg !== null && totalExpenses > 0) {
    lines.push(`• متوسط الصرف اليومي حتى اليوم: ${formatMoney(dailyAvg)} / يوم`);
  }

  lines.push(`• التحويلات الداخلية (${trCount}): ${formatMoney(totalTransfers)} (لا تُعد دخلاً أو مصروفاً)`);

  if (leakCount > 0) {
    lines.push(`⚠️ تسريبات مالية صغيرة محتملة (${leakCount}): ${formatMoney(leakTotal)}`);
  }

  if (topCatRes.rows.length > 0 && totalExpenses > 0) {
    lines.push('', '🏷️ توزيع الصرف حسب الفئة:');
    for (const row of topCatRes.rows) {
      const pct = ((Number(row.cat_total) / totalExpenses) * 100).toFixed(1);
      lines.push(`• ${row.category_name}: ${formatMoney(row.cat_total)} (${pct}%)`);
    }
  }

  let operationalTotal = 0;
  let savingsTotal = 0;
  lines.push('', '💳 الأرصدة الحالية:');
  for (const a of accRes.rows) {
    const bal = Number(a.current_balance);
    if (a.include_in_monthly_spend) operationalTotal += bal;
    else savingsTotal += bal;
    lines.push(`• ${a.name}: ${formatMoney(bal)}`);
  }
  lines.push(`• إجمالي السيولة التشغيلية: ${formatMoney(operationalTotal)}`);
  lines.push(`• الإجمالي الكلي (شامل المدخرات): ${formatMoney(operationalTotal + savingsTotal)}`);

  if (expCount > 0) {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      reply_markup: {
        inline_keyboard: [
          [{ text: `🔍 تفصيل فئات شهر ${monthKey}`, callback_data: `sum_cats:${monthKey}` }],
        ],
      },
    });
  } else {
    await sendMessage(chatId, lines.join('\n'));
  }
}

async function showSummaryCategoriesMenu(chatId, messageId, monthKey) {
  const res = await pool.query(
    `SELECT c.category_name, SUM(e.amount) AS total, COUNT(*) AS cnt
     FROM expenses e
     JOIN categories c ON c.id = e.category_id
     WHERE e.month_key = $1
     GROUP BY c.category_name
     ORDER BY total DESC`,
    [monthKey]
  );

  if (res.rows.length === 0) {
    await editOrSend(chatId, messageId, `لا توجد مصروفات مسجلة في شهر ${monthKey}.`);
    return;
  }

  const grandTotal = res.rows.reduce((s, r) => s + Number(r.total), 0);
  const keyboard = res.rows.map((r, idx) => {
    const pct = grandTotal > 0 ? ((Number(r.total) / grandTotal) * 100).toFixed(0) : '0';
    return [
      {
        text: `${r.category_name} — ${formatMoney(r.total)} (${pct}%)`,
        callback_data: `sum_cat:${monthKey}:${idx}`,
      },
    ];
  });
  keyboard.push([{ text: '❌ إغلاق', callback_data: 'ed_done' }]);

  await editOrSend(
    chatId,
    messageId,
    `🔍 تفصيل مصروفات شهر ${monthKey} (الإجمالي: ${formatMoney(grandTotal)})\nاضغط على أي فئة لعرض بنودها التفصيلية:`,
    { inline_keyboard: keyboard }
  );
}

async function showSummaryCategoryDetail(chatId, messageId, monthKey, catIdx) {
  const catsRes = await pool.query(
    `SELECT c.category_name, SUM(e.amount) AS total
     FROM expenses e
     JOIN categories c ON c.id = e.category_id
     WHERE e.month_key = $1
     GROUP BY c.category_name
     ORDER BY total DESC`,
    [monthKey]
  );
  const target = catsRes.rows[catIdx];
  if (!target) return;

  const catName = target.category_name;
  const catTotal = Number(target.total);

  const [sortRes, itemRes] = await Promise.all([
    pool.query(
      `SELECT c.sort_name, SUM(e.amount) AS total, COUNT(*) AS cnt
       FROM expenses e
       JOIN categories c ON c.id = e.category_id
       WHERE e.month_key = $1 AND c.category_name = $2
       GROUP BY c.sort_name
       ORDER BY total DESC`,
      [monthKey, catName]
    ),
    pool.query(
      `SELECT c.sort_name, e.item_name, SUM(e.amount) AS total, COUNT(*) AS cnt
       FROM expenses e
       JOIN categories c ON c.id = e.category_id
       WHERE e.month_key = $1 AND c.category_name = $2
       GROUP BY c.sort_name, e.item_name
       ORDER BY total DESC
       LIMIT 12`,
      [monthKey, catName]
    ),
  ]);

  const lines = [
    `🔍 تفصيل فئة «${catName}» — شهر ${monthKey}`,
    `الإجمالي: ${formatMoney(catTotal)}`,
    '',
    '📌 حسب البند:',
  ];

  for (const s of sortRes.rows) {
    const pct = catTotal > 0 ? ((Number(s.total) / catTotal) * 100).toFixed(1) : '0.0';
    lines.push(`• ${s.sort_name}: ${formatMoney(s.total)} (${pct}% — ${s.cnt} عمليات)`);
  }

  if (itemRes.rows.length > 0) {
    lines.push('', '🧾 أعلى الأصناف المسجلة:');
    for (const it of itemRes.rows) {
      lines.push(`• ${it.item_name} (${it.sort_name}): ${formatMoney(it.total)} (${it.cnt})`);
    }
  }

  await editOrSend(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      [
        { text: '⬅️ كل الفئات', callback_data: `sum_cats:${monthKey}` },
        { text: '✏️ تعديل مصروف', callback_data: 'ed_list:0' },
      ],
    ],
  });
}

async function sendHistory(chatId) {
  const res = await pool.query(`
    SELECT * FROM (
      SELECT
        'expense' AS kind,
        e.spent_at AS ts,
        e.amount,
        e.item_name AS title,
        c.sort_name || ' / ' || a.name AS details
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      JOIN accounts a ON a.id = e.account_id

      UNION ALL

      SELECT
        'income' AS kind,
        i.received_at AS ts,
        i.amount,
        i.source_name AS title,
        a.name AS details
      FROM income_entries i
      JOIN accounts a ON a.id = i.account_id

      UNION ALL

      SELECT
        'transfer' AS kind,
        t.transferred_at AS ts,
        t.amount,
        t.transfer_reason AS title,
        fa.name || ' -> ' || ta.name AS details
      FROM transfers t
      JOIN accounts fa ON fa.id = t.from_account_id
      JOIN accounts ta ON ta.id = t.to_account_id
    ) combined
    ORDER BY ts DESC
    LIMIT 10
  `);

  if (res.rows.length === 0) {
    await sendMessage(chatId, '📜 لا توجد أي عمليات مالية مسجلة حتى الآن.');
    return;
  }

  const lines = res.rows.map((r) => {
    const d = getDateKey(new Date(r.ts));
    if (r.kind === 'expense') return `🔻 [${d}] ${formatMoney(r.amount)} — ${r.title} (${r.details})`;
    if (r.kind === 'income') return `🟢 [${d}] +${formatMoney(r.amount)} — ${r.title} (${r.details})`;
    return `🔄 [${d}] ${formatMoney(r.amount)} — ${r.title} (${r.details})`;
  });

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `📜 آخر ${res.rows.length} عمليات مسجلة:\n${lines.join('\n')}`,
    reply_markup: {
      inline_keyboard: [[{ text: '✏️ تعديل / إعادة تصنيف مصروف', callback_data: 'ed_list:0' }]],
    },
  });
}

/* =========================================================
   معالجة ضغطات الأزرار التفاعلية (Callback Queries)
   ========================================================= */

async function handleCallbackQuery(cq) {
  const data = cq.data || '';
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!chatId || !messageId) return;

  if (!isAuthorized(chatId)) {
    await tgCall('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: 'عذراً، هذا البوت خاص وغير مصرح لك باستخدامه.',
      show_alert: true,
    });
    return;
  }

  try {
    await ensureMigrated();

    if (data === 'wiz_cancel') {
      clearSession(chatId);
      await editOrSend(chatId, messageId, 'تم إلغاء العملية.');
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data === 'ed_done') {
      clearSession(chatId);
      await editOrSend(chatId, messageId, '✅ تم إغلاق شاشة التعديل.');
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data === 'start_exp') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      await startInteractiveExpense(chatId);
      return;
    }

    // --- Expense Wizard (3-Level) ---
    if (data.startsWith('wiz_acc:')) {
      const accCode = data.split(':')[1];
      await showCategorySelection(chatId, messageId, accCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('wiz_cat:')) {
      const [, accCode, catIdxRaw] = data.split(':');
      await showSortSelection(chatId, messageId, accCode, parseInt(catIdxRaw, 10));
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('wiz_sort:')) {
      const [, accCode, categoryIdRaw] = data.split(':');
      const categoryId = parseEntityId(categoryIdRaw);
      if (!categoryId) return;
      await showQuickItemOrAmountPrompt(chatId, messageId, accCode, categoryId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('wiz_item:')) {
      const [, accCode, categoryIdRaw, itemKey] = data.split(':');
      const categoryId = parseEntityId(categoryIdRaw);
      if (!categoryId) return;
      const { cat, items } = await getSuggestedItemsForCategory(categoryId);
      if (!cat) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'البند غير موجود' });
        return;
      }
      const chosenItem = itemKey === 'custom' ? null : items[parseInt(itemKey, 10)] || null;
      await promptExpenseAmount(chatId, messageId, accCode, cat, chosenItem);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    // --- Edit Existing Expense Wizard ---
    if (data.startsWith('ed_list:')) {
      clearSession(chatId);
      const page = parseInt(data.split(':')[1], 10) || 0;
      await showEditableExpensesList(chatId, page, messageId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_open:')) {
      clearSession(chatId);
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'معرّف المصروف غير صالح' });
        return;
      }
      await showExpenseEditCard(chatId, expId, messageId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_cat:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      await showEditCategoryPicker(chatId, messageId, expId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_cidx:')) {
      const [, expIdRaw, catIdxRaw] = data.split(':');
      const expId = parseEntityId(expIdRaw);
      if (!expId) return;
      await showEditSortPicker(chatId, messageId, expId, parseInt(catIdxRaw, 10));
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_sort:')) {
      const [, expIdRaw, newCatIdRaw] = data.split(':');
      const expId = parseEntityId(expIdRaw);
      const newCatId = parseEntityId(newCatIdRaw);
      if (!expId || !newCatId) return;
      await applyExpenseCategoryChange(chatId, messageId, expId, newCatId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم تحديث التصنيف' });
      return;
    }

    if (data.startsWith('ed_item:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      await showEditItemPicker(chatId, messageId, expId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_ipick:')) {
      const [, expIdRaw, idxRaw] = data.split(':');
      const expId = parseEntityId(expIdRaw);
      if (!expId) return;
      const exp = await fetchExpenseDetail(expId);
      if (!exp) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'المصروف غير موجود' });
        return;
      }
      const { items } = await getSuggestedItemsForCategory(exp.category_id);
      const picked = items[parseInt(idxRaw, 10)];
      if (!picked) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'حاول مرة أخرى' });
        return;
      }
      await applyExpenseItemChange(chatId, messageId, expId, picked);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم تحديث اسم الصنف' });
      return;
    }

    if (data.startsWith('ed_iman:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      setSession(chatId, { step: 'WAIT_EDIT_ITEM', expId });
      await editOrSend(
        chatId,
        messageId,
        `✍️ اكتب الاسم / الوصف الجديد للمصروف (#${expId}) الآن (مثال: فاتورة كهرباء ديسمبر):`,
        { inline_keyboard: [[{ text: '⬅️ رجوع', callback_data: `ed_open:${expId}` }]] }
      );
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_amt:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      const exp = await fetchExpenseDetail(expId);
      if (!exp) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'المصروف غير موجود' });
        return;
      }
      setSession(chatId, { step: 'WAIT_EDIT_AMOUNT', expId });
      await editOrSend(
        chatId,
        messageId,
        `💵 تعديل مبلغ المصروف (#${expId} — ${exp.item_name})\nالمبلغ الحالي: ${formatMoney(exp.amount)}\n\nاكتب المبلغ الجديد بالأرقام الآن (وسيُعدّل رصيد الحساب تلقائياً بالفرق):`,
        { inline_keyboard: [[{ text: '⬅️ رجوع', callback_data: `ed_open:${expId}` }]] }
      );
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_acc:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      await showEditAccountPicker(chatId, messageId, expId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_accset:')) {
      const [, expIdRaw, newAccCode] = data.split(':');
      const expId = parseEntityId(expIdRaw);
      if (!expId) return;
      await applyExpenseAccountChange(chatId, messageId, expId, newAccCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم تحديث الحساب' });
      return;
    }

    // --- Summary Category Breakdown ---
    if (data.startsWith('sum_cats:')) {
      const monthKey = data.split(':')[1];
      await showSummaryCategoriesMenu(chatId, messageId, monthKey);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('sum_cat:')) {
      const [, monthKey, catIdxRaw] = data.split(':');
      await showSummaryCategoryDetail(chatId, messageId, monthKey, parseInt(catIdxRaw, 10));
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    // --- Income Wizard ---
    if (data.startsWith('inc_acc:')) {
      const accCode = data.split(':')[1];
      await showIncomeSourceSelection(chatId, messageId, accCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('inc_src:')) {
      const [, accCode, srcKey] = data.split(':');
      const presetSource = srcKey === 'custom' ? null : INCOME_PRESETS[parseInt(srcKey, 10)] || null;

      setSession(chatId, {
        step: 'WAIT_INCOME_AMOUNT',
        accCode,
        sourceName: presetSource,
      });

      const promptLine = presetSource
        ? `المصدر: ${presetSource}\n\nالخطوة 3 من 3 — اكتب مبلغ الدخل بالأرقام الآن (مثل: 5000):`
        : 'الخطوة 3 من 3 — اكتب مبلغ الدخل وبجانبه اسم المصدر الآن (مثل: 3500 عمولة تصميم):';

      await editOrSend(chatId, messageId, `الحساب: ${accountLabel(accCode)}\n${promptLine}`, {
        inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
      });
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    // --- Transfer Wizard ---
    if (data.startsWith('tr_from:')) {
      const fromCode = data.split(':')[1];
      await showTransferToSelection(chatId, messageId, fromCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('tr_to:')) {
      const [, fromCode, toCode] = data.split(':');
      setSession(chatId, {
        step: 'WAIT_TRANSFER_AMOUNT',
        fromCode,
        toCode,
      });

      await editOrSend(
        chatId,
        messageId,
        [
          `من: ${accountLabel(fromCode)}`,
          `إلى: ${accountLabel(toCode)}`,
          '',
          'الخطوة 3 من 3 — اكتب مبلغ التحويل بالأرقام الآن (ويمكنك كتابة السبب اختيارياً، مثل: 2000 سحب مصروف البيت):',
        ].join('\n'),
        { inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]] }
      );
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    // --- Undo Operations ---
    if (data.startsWith('undo_exp:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const delRes = await client.query(
          'DELETE FROM expenses WHERE id = $1 RETURNING id, account_id, amount, item_name',
          [expId]
        );
        if (delRes.rows.length === 0) {
          await client.query('ROLLBACK');
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم إلغاؤه مسبقاً' });
          return;
        }
        const exp = delRes.rows[0];
        await client.query('UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2', [exp.amount, exp.account_id]);
        await client.query('COMMIT');

        await editOrSend(
          chatId,
          messageId,
          `↩️ تم حذف المصروف (${formatMoney(exp.amount)} — ${exp.item_name}) وإرجاع المبلغ للحساب.`
        );
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم الحذف وإرجاع الرصيد' });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return;
    }

    if (data.startsWith('undo_inc:')) {
      const incId = parseEntityId(data.split(':')[1]);
      if (!incId) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const delRes = await client.query(
          'DELETE FROM income_entries WHERE id = $1 RETURNING id, account_id, amount, source_name',
          [incId]
        );
        if (delRes.rows.length === 0) {
          await client.query('ROLLBACK');
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم إلغاؤه مسبقاً' });
          return;
        }
        const inc = delRes.rows[0];
        await client.query('UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2', [inc.amount, inc.account_id]);
        await client.query('COMMIT');

        await editOrSend(
          chatId,
          messageId,
          `↩️ تم إلغاء الدخل (${formatMoney(inc.amount)} — ${inc.source_name}) وخصم المبلغ من الحساب.`
        );
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم الإلغاء وتحديث الرصيد' });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return;
    }

    if (data.startsWith('undo_tr:')) {
      const trId = parseEntityId(data.split(':')[1]);
      if (!trId) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const delRes = await client.query(
          'DELETE FROM transfers WHERE id = $1 RETURNING id, from_account_id, to_account_id, amount, transfer_reason',
          [trId]
        );
        if (delRes.rows.length === 0) {
          await client.query('ROLLBACK');
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم إلغاؤه مسبقاً' });
          return;
        }
        const tr = delRes.rows[0];
        await client.query('UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2', [tr.amount, tr.from_account_id]);
        await client.query('UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2', [tr.amount, tr.to_account_id]);
        await client.query('COMMIT');

        await editOrSend(
          chatId,
          messageId,
          `↩️ تم إلغاء التحويل (${formatMoney(tr.amount)} — ${tr.transfer_reason}) وإعادة الأرصدة كما كانت.`
        );
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم الإلغاء وإعادة الأرصدة' });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return;
    }

    await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
  } catch (err) {
    console.error(`Callback error [${data}]:`, err);
    const shortReason = truncateText(err.message || 'غير معروف', 120);
    try {
      await tgCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: `حدث خطأ: ${shortReason}`,
        show_alert: true,
      });
    } catch (cbErr) {
      console.error('Failed to answerCallbackQuery:', cbErr.message);
    }
  }
}

/* =========================================================
   معالجة الرسائل النصية والأوامر
   ========================================================= */

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const text = (msg.text || '').trim();
  if (!chatId || !text) return;

  if (text === '/myid') {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `رقم المعرّف الخاص بك (Chat ID) هو:\n${chatId}\n\nلإغلاق البوت على أفراد الأسرة فقط، أضف متغير البيئة ALLOWED_CHAT_IDS في Render وضع فيه أرقامكم مفصولة بفاصلة.`,
    });
    return;
  }

  if (!isAuthorized(chatId)) {
    console.warn(`Unauthorized access attempt from chat_id=${chatId}`);
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'عذراً، هذا البوت خاص بالأسرة وغير مصرح لك باستخدامه.',
    });
    return;
  }

  await ensureMigrated();

  if (text === '/new' || text === '➕ تسجيل مصروف') {
    await startInteractiveExpense(chatId);
    return;
  }

  if (text === '/edit' || text === '✏️ تعديل مصروف') {
    clearSession(chatId);
    await showEditableExpensesList(chatId, 0, null);
    return;
  }

  if (text === '/income' || text === '💰 تسجيل دخل') {
    await startInteractiveIncome(chatId);
    return;
  }

  if (text === '/transfer' || text === '🔄 تحويل بين الحسابات') {
    await startInteractiveTransfer(chatId);
    return;
  }

  if (text === '/start' || text === '/help' || text === '❓ المساعدة') {
    clearSession(chatId);
    await sendHelp(chatId);
    return;
  }

  if (text === '/balances' || text === '💳 الأرصدة') {
    clearSession(chatId);
    await sendBalances(chatId);
    return;
  }

  if (text === '/today' || text === '📅 مصروفات اليوم') {
    clearSession(chatId);
    await sendToday(chatId);
    return;
  }

  if (text === '/history' || text === '📜 آخر العمليات') {
    clearSession(chatId);
    await sendHistory(chatId);
    return;
  }

  if (text === '📊 ملخص الشهر' || text.startsWith('/summary')) {
    clearSession(chatId);
    const parts = normalizeNumerals(text).split(/\s+/);
    const customMonth = parts[1] && /^\d{4}-\d{2}$/.test(parts[1]) ? parts[1] : null;
    await sendSummary(chatId, customMonth);
    return;
  }

  const session = getSession(chatId);
  if (session) {
    if (session.step === 'WAIT_EDIT_ITEM') {
      const newName = text.trim();
      if (newName.length < 2) {
        await sendMessage(chatId, 'اكتب وصفاً واضحاً (حرفين على الأقل) للمصروف.');
        return;
      }
      clearSession(chatId);
      await applyExpenseItemChange(chatId, null, session.expId, newName);
      return;
    }

    if (session.step === 'WAIT_EDIT_AMOUNT') {
      const { amount } = extractAmountAndNote(text);
      if (!amount || amount <= 0 || amount > 100000000) {
        await sendMessage(chatId, 'اكتب المبلغ الجديد رقماً صحيحاً أكبر من صفر (مثل: 250).');
        return;
      }
      clearSession(chatId);
      await applyExpenseAmountChange(chatId, session.expId, amount);
      return;
    }

    const { amount, note } = extractAmountAndNote(text);
    if (!amount || amount <= 0 || amount > 100000000) {
      await sendMessage(chatId, 'من فضلك اكتب مبلغاً صحيحاً أكبر من صفر (مثل: 150 أو ١٥٠)، أو اضغط إلغاء.');
      return;
    }

    if (session.step === 'WAIT_EXPENSE_AMOUNT') {
      if (session.requireNote && !note) {
        await sendMessage(
          chatId,
          '⚠️ هذا البند يتطلب كتابة وصف بجانب المبلغ حتى لا تبقى العملية مجهولة.\nمثال: 250 تغيير مفتاح كهرباء المطبخ'
        );
        return;
      }

      let finalItem;
      if (session.selectedItem && note) {
        finalItem = `${session.selectedItem} (${note})`;
      } else if (session.selectedItem) {
        finalItem = session.selectedItem;
      } else {
        finalItem = note || session.sortName;
      }

      clearSession(chatId);
      await saveExpenseTransaction({
        chatId,
        accCode: session.accCode,
        categoryId: session.categoryId,
        amount,
        itemName: finalItem,
        rawMessage: `[Wizard v3.1] ${amount} ${finalItem} (${session.accCode})`,
      });
      return;
    }

    clearSession(chatId);

    if (session.step === 'WAIT_INCOME_AMOUNT') {
      await saveIncomeTransaction({
        chatId,
        accCode: session.accCode,
        amount,
        sourceName: note || session.sourceName || 'دخل منزل',
      });
      return;
    }

    if (session.step === 'WAIT_TRANSFER_AMOUNT') {
      await saveTransferTransaction({
        chatId,
        fromCode: session.fromCode,
        toCode: session.toCode,
        amount,
        reason: note,
      });
      return;
    }
  }

  if (text.startsWith('/')) return;

  const normalized = normalizeNumerals(text);

  if (normalized.startsWith('تحويل')) {
    const parts = normalized.split(/\s+/);
    const amount = parseFloat(parts[1]);
    if (!amount || amount <= 0) {
      await sendMessage(chatId, 'صيغة التحويل: تحويل <المبلغ> <من: بنك/كاش/محفظة/مدخرات> <إلى: بنك/كاش/محفظة/مدخرات> <السبب>');
      return;
    }
    const fromCode = detectAccountCode(parts[2], null);
    const toCode = detectAccountCode(parts[3], null);
    if (!fromCode || !toCode) {
      await sendMessage(chatId, 'حدد حساب المصدر وحساب الوجهة بوضوح (كاش / بنك / محفظة / مدخرات)، أو استخدم زر «🔄 تحويل بين الحسابات».');
      return;
    }
    const reason = parts.slice(4).join(' ');
    await saveTransferTransaction({ chatId, fromCode, toCode, amount, reason });
    return;
  }

  if (normalized.startsWith('دخل')) {
    const parts = normalized.split(/\s+/);
    const amount = parseFloat(parts[1]);
    if (!amount || amount <= 0) {
      await sendMessage(chatId, 'صيغة الدخل: دخل <المبلغ> <الحساب: بنك/كاش/محفظة> <المصدر>');
      return;
    }
    const accCode = detectAccountCode(parts[2], detectAccountCode(normalized, 'cash'));
    const sourceName = parts.slice(3).join(' ') || 'دخل منزل';
    await saveIncomeTransaction({ chatId, accCode, amount, sourceName });
    return;
  }

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: 'لتسجيل أو تعديل عملية بدقة دون أخطاء، اختر من الأزرار:',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '➕ تسجيل مصروف', callback_data: 'start_exp' },
          { text: '✏️ تعديل مصروف مسجل', callback_data: 'ed_list:0' },
        ],
      ],
    },
  });
}

async function processUpdate(update) {
  const updateId = update?.update_id;
  if (typeof updateId === 'number') {
    if (processedUpdates.has(updateId)) return;
    processedUpdates.add(updateId);
    if (processedUpdates.size > MAX_PROCESSED_UPDATES) {
      const oldest = processedUpdates.values().next().value;
      processedUpdates.delete(oldest);
    }
  }

  try {
    if (update.message) {
      await handleMessage(update.message);
    } else if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    }
  } catch (err) {
    console.error('Update handling error:', err);
  }
}

/* =========================================================
   خادم HTTP + Webhook (Render Free Web Service)
   ========================================================= */

function startHttpServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          version: 'v3.1',
          migrated: migrationDone,
          mode: WEBHOOK_BASE_URL ? 'webhook' : 'polling',
          timeCairo: getCairoNowParts().formattedNow,
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/webhook') {
      const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
      if (secretHeader !== WEBHOOK_SECRET) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }

      let body = '';
      let tooLarge = false;
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) {
          tooLarge = true;
          res.writeHead(413);
          res.end('Payload Too Large');
          req.destroy();
        }
      });
      req.on('end', () => {
        if (tooLarge) return;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        try {
          const update = JSON.parse(body);
          processUpdate(update);
        } catch (err) {
          console.error('Invalid webhook JSON:', err.message);
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`HTTP server listening on 0.0.0.0:${PORT}`);
  });

  return server;
}

async function pollLoop() {
  try {
    await tgCall('deleteWebhook', { drop_pending_updates: false });
  } catch (err) {
    console.error('Failed to delete webhook:', err.message);
  }

  let offset = 0;
  console.log('House expenses bot v3.1 running in LOCAL POLLING mode...');
  while (true) {
    try {
      const updates = await tgCall('getUpdates', { offset, timeout: 30 });
      for (const u of updates) {
        offset = u.update_id + 1;
        await processUpdate(u);
      }
    } catch (err) {
      console.error('Polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function registerWebhookWithRetry(webhookEndpoint, retries = 5) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await tgCall('setWebhook', {
        url: webhookEndpoint,
        secret_token: WEBHOOK_SECRET,
      });
      console.log(`House expenses bot v3.1 running in WEBHOOK mode: ${webhookEndpoint}`);
      return;
    } catch (err) {
      console.error(`setWebhook attempt ${attempt}/${retries} failed:`, err.message);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
  }
}

async function boot() {
  const server = startHttpServer();

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      try {
        await pool.end();
      } catch (e) {
        console.error('Error closing PG pool:', e.message);
      }
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await ensureMigrated();

  try {
    await setupBotCommands();
  } catch (err) {
    console.error('Failed to set commands:', err.message);
  }

  if (WEBHOOK_BASE_URL) {
    const webhookEndpoint = `${WEBHOOK_BASE_URL}/webhook`;
    await registerWebhookWithRetry(webhookEndpoint);
  } else {
    await pollLoop();
  }
}

boot().catch((err) => {
  console.error('Fatal boot error:', err);
  process.exit(1);
});
