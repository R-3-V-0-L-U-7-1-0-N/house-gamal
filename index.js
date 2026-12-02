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
// مثال في متغيرات بيئة Render: ALLOWED_CHAT_IDS=123456789,987654321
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

// إعداد Pool متوافق مع Neon Serverless PostgreSQL
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Unexpected idle PostgreSQL client error:', err.message);
});

// إدارة جلسات الإدخال التفاعلي مع مهلة انتهاء (15 دقيقة) لمنع تضارب الجلسات القديمة
const SESSION_TTL_MS = 15 * 60 * 1000;
const userSessions = new Map();

// منع تكرار تنفيذ نفس التحديث عند إعادة محاولة Telegram أثناء Cold Start
const processedUpdates = new Set();
const MAX_PROCESSED_UPDATES = 500;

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
    [{ text: '🔄 تحويل بين الحسابات' }, { text: '📊 ملخص الشهر' }],
    [{ text: '📅 مصروفات اليوم' }, { text: '💳 الأرصدة' }],
    [{ text: '📜 آخر العمليات' }, { text: '❓ المساعدة' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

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

// تحويل الأرقام العربية والفارسية والفواصل العشرية إلى صيغة قياسية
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
    // تجاهل خطأ Telegram غير الحرج عند الضغط المكرر على نفس الزر
    if (method === 'editMessageText' && String(data.description || '').includes('message is not modified')) {
      return null;
    }
    throw new Error(`Telegram API error (${method}): ${JSON.stringify(data)}`);
  }
  return data.result;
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
      { command: 'new', description: 'تسجيل مصروف جديد بالأزرار' },
      { command: 'income', description: 'تسجيل دخل جديد بالأزرار' },
      { command: 'transfer', description: 'تحويل بين الحسابات بالأزرار' },
      { command: 'summary', description: 'ملخص الشهر الحالي (أو /summary 2026-12)' },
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

/* =========================================================
   1) معالج تسجيل المصروف التفاعلي بالأزرار (Expense Wizard)
   ========================================================= */

async function startInteractiveExpense(chatId) {
  clearSession(chatId);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: '🧾 تسجيل مصروف جديد\nالخطوة 1 من 3 — اختر الحساب الذي دفعت منه:',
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
    'SELECT DISTINCT category_name FROM categories ORDER BY category_name'
  );
  const rows = res.rows;
  const keyboard = [];
  for (let i = 0; i < rows.length; i += 2) {
    const rowBtns = [
      { text: rows[i].category_name, callback_data: `wiz_cat:${accCode}:${i}` },
    ];
    if (rows[i + 1]) {
      rowBtns.push({
        text: rows[i + 1].category_name,
        callback_data: `wiz_cat:${accCode}:${i + 1}`,
      });
    }
    keyboard.push(rowBtns);
  }
  keyboard.push([{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]);

  await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `الحساب: ${accountLabel(accCode)}\nالخطوة 2 من 3 — اختر الفئة الرئيسية للمصروف:`,
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function showSortSelection(chatId, messageId, accCode, catIndex) {
  const catRes = await pool.query(
    'SELECT DISTINCT category_name FROM categories ORDER BY category_name'
  );
  const chosenCat = catRes.rows[catIndex]?.category_name;
  if (!chosenCat) return;

  const sortRes = await pool.query(
    'SELECT id, sort_name FROM categories WHERE category_name = $1 ORDER BY id',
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

  await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `الحساب: ${accountLabel(accCode)}\nالفئة: ${chosenCat}\nاختر السورت التفصيلي:`,
    reply_markup: { inline_keyboard: keyboard },
  });
}

/* =========================================================
   2) معالج تسجيل الدخل التفاعلي بالأزرار (Income Wizard)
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

  await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `الحساب: ${accountLabel(accCode)}\nالخطوة 2 من 3 — اختر مصدر الدخل:`,
    reply_markup: { inline_keyboard: keyboard },
  });
}

/* =========================================================
   3) معالج التحويل بين الحسابات بالأزرار (Transfer Wizard)
   ========================================================= */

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

  await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `من حساب: ${accountLabel(fromCode)}\nالخطوة 2 من 3 — اختر الحساب المستقبِل للتحويل:`,
    reply_markup: { inline_keyboard: keyboard },
  });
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
      await sendMessage(chatId, 'تعذر العثور على الحساب أو الفئة المطلوبة في قاعدة البيانات.');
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
      `✅ تم حفظ المصروف: ${formatMoney(amount)} (${nowParts.dateKey})`,
      `• الصنف: ${finalItem}`,
      `• الفئة: ${cat.category_name} | السورت: ${cat.sort_name}`,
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
          [{ text: '❌ إلغاء هذه العملية', callback_data: `undo_exp:${expId}` }],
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

    if (!fromAcc || !toAcc || fromAcc.id === toAcc.id) {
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
   التقارير والأرصدة وسجل العمليات
   ========================================================= */

async function sendHelp(chatId) {
  const now = getCairoNowParts();
  await sendMessage(
    chatId,
    [
      '🏠 نظام إدارة مصاريف المنزل',
      `التاريخ: ${now.dateKey} | الشهر المحاسبي: ${now.monthKey} (توقيت القاهرة)`,
      '',
      'الأزرار التفاعلية (الطريقة الأسرع والأدق):',
      '• ➕ تسجيل مصروف: تختار الحساب والفئة والسورت ثم تكتب المبلغ.',
      '• 💰 تسجيل دخل: تختار الحساب والمصدر ثم تكتب المبلغ.',
      '• 🔄 تحويل بين الحسابات: تختار من/إلى ثم تكتب المبلغ.',
      '• 📊 ملخص الشهر: عرض الدخل والمصروف والفائض وأعلى الفئات (أو اكتب /summary 2026-11 لشهر سابق).',
      '• 📜 آخر العمليات: مراجعة آخر 10 حركات مالية.',
      '',
      'اختصارات كتابية سريعة (اختيارية):',
      '• دخل 5000 بنك راتب',
      '• تحويل 2000 بنك كاش مصروف البيت',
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
    `SELECT e.amount, e.item_name, c.sort_name, a.name AS account_name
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
  await sendMessage(
    chatId,
    `📅 مصروفات يوم ${todayKey} (${res.rows.length} عمليات):\n${lines.join('\n')}\n──────────\nالإجمالي: ${formatMoney(total)}`
  );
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
       LIMIT 3`,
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
    lines.push('', '🏷️ أعلى فئات الصرف هذا الشهر:');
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

  await sendMessage(chatId, lines.join('\n'));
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

  await sendMessage(chatId, `📜 آخر ${res.rows.length} عمليات مسجلة:\n${lines.join('\n')}`);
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
    if (data === 'wiz_cancel') {
      clearSession(chatId);
      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: 'تم إلغاء عملية الإدخال.',
      });
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data === 'start_exp') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      await startInteractiveExpense(chatId);
      return;
    }

    // --- Expense Wizard ---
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
      const categoryId = parseInt(categoryIdRaw, 10);
      const catRes = await pool.query(
        'SELECT id, category_name, sort_name FROM categories WHERE id = $1',
        [categoryId]
      );
      const cat = catRes.rows[0];
      if (!cat) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'البند غير موجود' });
        return;
      }

      setSession(chatId, {
        step: 'WAIT_EXPENSE_AMOUNT',
        accCode,
        categoryId: cat.id,
        categoryName: cat.category_name,
        sortName: cat.sort_name,
      });

      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: [
          `الحساب: ${accountLabel(accCode)}`,
          `البند: ${cat.category_name} -> ${cat.sort_name}`,
          '',
          'الخطوة 3 من 3 — اكتب المبلغ بالأرقام الآن (ويمكنك إضافة اسم الصنف اختيارياً، مثل: 150 أو 150 طماطم وخيار):',
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
        },
      });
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

      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `الحساب: ${accountLabel(accCode)}\n${promptLine}`,
        reply_markup: {
          inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
        },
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

      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: [
          `من: ${accountLabel(fromCode)}`,
          `إلى: ${accountLabel(toCode)}`,
          '',
          'الخطوة 3 من 3 — اكتب مبلغ التحويل بالأرقام الآن (ويمكنك كتابة السبب اختيارياً، مثل: 2000 سحب مصروف البيت):',
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
        },
      });
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    // --- Undo Expense ---
    if (data.startsWith('undo_exp:')) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const expId = parseInt(data.split(':')[1], 10);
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

        await tgCall('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: `↩️ تم إلغاء المصروف (${formatMoney(exp.amount)} — ${exp.item_name}) وإرجاع المبلغ للحساب.`,
        });
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم الإلغاء وإرجاع الرصيد' });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return;
    }

    // --- Undo Income ---
    if (data.startsWith('undo_inc:')) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const incId = parseInt(data.split(':')[1], 10);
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

        await tgCall('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: `↩️ تم إلغاء الدخل (${formatMoney(inc.amount)} — ${inc.source_name}) وخصم المبلغ من الحساب.`,
        });
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم الإلغاء وتحديث الرصيد' });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return;
    }

    // --- Undo Transfer ---
    if (data.startsWith('undo_tr:')) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const trId = parseInt(data.split(':')[1], 10);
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

        await tgCall('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: `↩️ تم إلغاء التحويل (${formatMoney(tr.amount)} — ${tr.transfer_reason}) وإعادة الأرصدة كما كانت.`,
        });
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
    console.error('Callback error:', err);
    await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'حدث خطأ غير متوقع', show_alert: true });
  }
}

/* =========================================================
   معالجة الرسائل النصية والأوامر
   ========================================================= */

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const text = (msg.text || '').trim();
  if (!chatId || !text) return;

  // أمر عرض المعرّف متاح دائماً لتسهيل إعداد ALLOWED_CHAT_IDS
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

  if (text === '/new' || text === '➕ تسجيل مصروف') {
    await startInteractiveExpense(chatId);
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

  // استكمال جلسة الإدخال التفاعلي (انتظار المبلغ اليدوي)
  const session = getSession(chatId);
  if (session) {
    const { amount, note } = extractAmountAndNote(text);
    if (!amount || amount <= 0 || amount > 100000000) {
      await sendMessage(chatId, 'من فضلك اكتب مبلغاً صحيحاً أكبر من صفر (مثل: 150 أو ١٥٠)، أو اضغط إلغاء.');
      return;
    }

    clearSession(chatId);

    if (session.step === 'WAIT_EXPENSE_AMOUNT') {
      await saveExpenseTransaction({
        chatId,
        accCode: session.accCode,
        categoryId: session.categoryId,
        amount,
        itemName: note || session.sortName,
        rawMessage: `[Wizard] ${amount} ${note || session.sortName} (${session.accCode})`,
      });
      return;
    }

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

  // دعم الاختصارات الكتابية السريعة للدخل والتحويل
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
    text: 'لتسجيل عملية بدقة دون أخطاء، اختر من الأزرار السفلية أو اضغط هنا للبدء:',
    reply_markup: {
      inline_keyboard: [[{ text: '➕ تسجيل مصروف الآن', callback_data: 'start_exp' }]],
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
   خادم HTTP + Webhook (متوافق مع Render Free Web Service)
   ========================================================= */

function startHttpServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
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
  console.log('House expenses bot running in LOCAL POLLING mode...');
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
      console.log(`House expenses bot running in WEBHOOK mode: ${webhookEndpoint}`);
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
