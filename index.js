require('dotenv').config();
const { Pool } = require('pg');

const TIMEZONE = 'Africa/Cairo';
const BOT_TOKEN = process.env.BOT_TOKEN;
const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;

if (!BOT_TOKEN) {
  console.error('BOT_TOKEN is missing in .env');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// حالة الإدخال التفاعلي لكل شات في الذاكرة
// state = { step: 'WAIT_AMOUNT' | 'WAIT_ITEM', accountCode, categoryId, categoryName, sortName, expenseType, amount }
const userSessions = new Map();

const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '➕ تسجيل مصروف' }, { text: '💰 تسجيل دخل' }],
    [{ text: '🔄 تحويل بين الحسابات' }, { text: '📊 ملخص الشهر' }],
    [{ text: '📅 مصروفات اليوم' }, { text: '💳 الأرصدة' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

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

async function tgCall(method, payload = {}) {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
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
      { command: 'new', description: 'تسجيل مصروف جديد بالأزرار خطوة بخطوة' },
      { command: 'summary', description: 'ملخص الشهر الحالي والدخل والفائض والأرصدة' },
      { command: 'today', description: 'عرض مصروفات اليوم الحالي' },
      { command: 'balances', description: 'عرض أرصدة الكاش والبنك والمحافظ والمدخرات' },
      { command: 'start', description: 'بدء التشغيل وعرض التاريخ والشهر الحالي' },
    ],
  });
}

function detectAccountCode(text) {
  const t = text.toLowerCase();
  if (t.includes('مدخرات') || t.includes('ادخار') || t.includes('savings')) return 'prev_savings';
  if (t.includes('بنك') || t.includes('فيزا') || t.includes('bank')) return 'bank';
  if (t.includes('محفظة') || t.includes('انستاباي') || t.includes('إنستاباي') || t.includes('فودافون') || t.includes('wallet')) return 'ewallet';
  if (t.includes('كاش') || t.includes('نقدي') || t.includes('cash')) return 'cash';
  return 'cash';
}

async function startInteractiveExpense(chatId) {
  userSessions.delete(chatId);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: 'الخطوة 1 من 3 — اختر الحساب الذي دفعت منه:',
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

  const accLabels = {
    cash: 'كاش منزلي',
    bank: 'حساب بنكي',
    ewallet: 'محفظة إلكترونية',
  };

  await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `الحساب: ${accLabels[accCode] || accCode}
الخطوة 2 من 3 — اختر الفئة الرئيسية للمصروف:`,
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
    text: `الفئة: ${chosenCat}
اختر السورت التفصيلي:`,
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function saveExpenseTransaction({ chatId, accCode, categoryId, amount, itemName, rawMessage }) {
  const nowParts = getCairoNowParts();
  const monthKey = nowParts.monthKey;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const accRes = await client.query(
      'SELECT id, code, name, current_balance FROM accounts WHERE code = $1',
      [accCode]
    );
    const acc = accRes.rows[0];

    const catRes = await client.query(
      'SELECT id, category_name, sort_name, default_expense_type FROM categories WHERE id = $1',
      [categoryId]
    );
    const cat = catRes.rows[0];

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

    await client.query('COMMIT');

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: [
        `✅ تم حفظ المصروف: ${amount.toFixed(2)} ج.م (${nowParts.dateKey})`,
        `• الصنف: ${finalItem}`,
        `• الفئة: ${cat.category_name} | السورت: ${cat.sort_name}`,
        `• النوع: ${cat.default_expense_type}`,
        `• الحساب: ${acc.name} (المتبقي: ${Number(upd.rows[0].current_balance).toFixed(2)} ج.م)`,
      ].join('\n'),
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

async function sendHelp(chatId) {
  const now = getCairoNowParts();
  await sendMessage(
    chatId,
    [
      'أهلاً بك في نظام مصاريف المنزل.',
      `التاريخ الحالي: ${now.dateKey} | الشهر المحاسبي: ${now.monthKey} (بتوقيت القاهرة).`,
      'طرق الإدخال المتاحة:',
      '1️⃣ بالأزرار خطوة بخطوة: اضغط زر «➕ تسجيل مصروف» واختر الحساب والفئة ثم اكتب المبلغ يدوياً.',
      '2️⃣ إدخال سريع بسطر واحد: اكتب مثلاً «150 خضار كاش» أو «دخل 5000 بنك راتب» أو «تحويل 2000 بنك كاش».',
    ].join('\n')
  );
}

async function sendBalances(chatId) {
  const res = await pool.query('SELECT code, name, current_balance FROM accounts ORDER BY id');
  const lines = res.rows.map((a) => `• ${a.name} (${a.code}): ${Number(a.current_balance).toFixed(2)} ج.م`);
  await sendMessage(chatId, `أرصدة حسابات المنزل:\n${lines.join('\n')}`);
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
    await sendMessage(chatId, `اليوم (${todayKey}): لا توجد مصروفات مسجلة حتى الآن.`);
    return;
  }

  const total = res.rows.reduce((sum, r) => sum + Number(r.amount), 0);
  const lines = res.rows.map(
    (r) => `• ${Number(r.amount).toFixed(2)} ج.م — ${r.item_name} (${r.sort_name} / ${r.account_name})`
  );
  await sendMessage(
    chatId,
    `مصروفات يوم ${todayKey} (${res.rows.length} عمليات):\n${lines.join('\n')}\nالإجمالي: ${total.toFixed(2)} ج.م`
  );
}

async function sendSummary(chatId) {
  const monthKey = getMonthKey();
  const [incRes, expRes, trRes, accRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(i.amount), 0) AS total_income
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
    pool.query('SELECT code, name, current_balance FROM accounts ORDER BY id'),
  ]);

  const totalIncome = Number(incRes.rows[0].total_income);
  const totalExpenses = Number(expRes.rows[0].total_expenses);
  const expCount = Number(expRes.rows[0].exp_count);
  const totalTransfers = Number(trRes.rows[0].total_transfers);
  const trCount = Number(trRes.rows[0].tr_count);
  const netSurplus = totalIncome - totalExpenses;
  const savingsRate = totalIncome > 0 ? ((netSurplus / totalIncome) * 100).toFixed(1) : '0.0';

  const accLines = accRes.rows.map(
    (a) => `• ${a.name}: ${Number(a.current_balance).toFixed(2)} ج.م`
  );

  await sendMessage(
    chatId,
    [
      `ملخص شهر ${monthKey} (بتوقيت القاهرة):`,
      `• إجمالي الدخل التشغيلي: ${totalIncome.toFixed(2)} ج.م`,
      `• إجمالي مصروفات المنزل (${expCount} عمليات): ${totalExpenses.toFixed(2)} ج.م`,
      `• صافي الفائض/العجز الشهري: ${netSurplus.toFixed(2)} ج.م (نسبة الادخار: ${savingsRate}%)`,
      `• التحويلات الداخلية (${trCount} عمليات): ${totalTransfers.toFixed(2)} ج.م (لا تُعد دخلاً أو مصروفاً)`,
      'الأرصدة الحالية:',
      ...accLines,
    ].join('\n')
  );
}

async function handleCallbackQuery(cq) {
  const data = cq.data || '';
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!chatId || !messageId) return;

  try {
    if (data === 'wiz_cancel') {
      userSessions.delete(chatId);
      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: 'تم إلغاء عملية الإدخال.',
      });
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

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

      userSessions.set(chatId, {
        step: 'WAIT_AMOUNT',
        accCode,
        categoryId: cat.id,
        categoryName: cat.category_name,
        sortName: cat.sort_name,
      });

      const accLabels = {
        cash: 'كاش منزلي',
        bank: 'حساب بنكي',
        ewallet: 'محفظة إلكترونية',
      };

      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: [
          `الحساب: ${accLabels[accCode] || accCode}`,
          `البند: ${cat.category_name} -> ${cat.sort_name}`,
          '',
          'الخطوة 3 من 3 — اكتب المبلغ بالأرقام الآن (ويمكنك كتابة اسم الصنف جنبه اختيارياً، مثل: 150 أو 150 طماطم وخيار):',
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [[{ text: '❌ إلغاء', callback_data: 'wiz_cancel' }]],
        },
      });
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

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
          text: `تم إلغاء المصروف (${Number(exp.amount).toFixed(2)} ج.م — ${exp.item_name}) وإرجاع المبلغ للحساب.`,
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

    await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
  } catch (err) {
    console.error(err);
    await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'حدث خطأ', show_alert: true });
  }
}

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const text = (msg.text || '').trim();
  if (!chatId || !text) return;

  // أوامر الأزرار الرئيسية تلغي أي جلسة معلقة وتنفذ الأمر فوراً
  if (text === '/new' || text === '➕ تسجيل مصروف') {
    await startInteractiveExpense(chatId);
    return;
  }

  if (text === '💰 تسجيل دخل') {
    userSessions.delete(chatId);
    await sendMessage(chatId, 'لتسجيل دخل، اكتب الصيغة التالية:\nدخل <المبلغ> <الحساب: بنك/كاش/محفظة> <المصدر>\nمثال: دخل 5000 بنك مرتب');
    return;
  }

  if (text === '🔄 تحويل بين الحسابات') {
    userSessions.delete(chatId);
    await sendMessage(chatId, 'لتسجيل تحويل بين الحسابات، اكتب:\nتحويل <المبلغ> <من> <إلى> <السبب>\nمثال: تحويل 2000 بنك كاش مصروف البيت');
    return;
  }

  if (text === '/start' || text === '/help' || text === '❓ المساعدة') {
    userSessions.delete(chatId);
    await sendHelp(chatId);
    return;
  }

  if (text === '/balances' || text === '💳 الأرصدة') {
    userSessions.delete(chatId);
    await sendBalances(chatId);
    return;
  }

  if (text === '/today' || text === '📅 مصروفات اليوم') {
    userSessions.delete(chatId);
    await sendToday(chatId);
    return;
  }

  if (text === '/summary' || text === '📊 ملخص الشهر') {
    userSessions.delete(chatId);
    await sendSummary(chatId);
    return;
  }

  // استكمال جلسة الإدخال التفاعلي بالأزرار (انتظار المبلغ اليدوي)
  const session = userSessions.get(chatId);
  if (session && session.step === 'WAIT_AMOUNT') {
    const match = text.match(/(\d+(?:\.\d+)?)/);
    if (!match) {
      await sendMessage(chatId, 'من فضلك اكتب المبلغ رقماً صحيحاً (مثل: 150 أو 150 طماطم)، أو اضغط إلغاء.');
      return;
    }

    const amount = parseFloat(match[1]);
    if (amount <= 0) {
      await sendMessage(chatId, 'يجب أن يكون المبلغ أكبر من صفر.');
      return;
    }

    const itemName = text.replace(match[0], '').trim() || session.sortName;
    userSessions.delete(chatId);

    await saveExpenseTransaction({
      chatId,
      accCode: session.accCode,
      categoryId: session.categoryId,
      amount,
      itemName,
      rawMessage: `[Wizard] ${amount} ${itemName} (${session.accCode})`,
    });
    return;
  }

  if (text.startsWith('/')) return;

  // دعم التحويل السريع بسطر واحد
  const nowParts = getCairoNowParts();
  const monthKey = nowParts.monthKey;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (text.startsWith('تحويل')) {
      const parts = text.split(/\s+/);
      const amount = parseFloat(parts[1]);
      if (!amount || amount <= 0) {
        await client.query('ROLLBACK');
        await sendMessage(chatId, 'صيغة التحويل: تحويل <المبلغ> <من: بنك/كاش/محفظة/مدخرات> <إلى: بنك/كاش/محفظة/مدخرات>');
        return;
      }
      const fromCode = detectAccountCode(parts[2] || '');
      const toCode = detectAccountCode(parts[3] || '');
      const reason = parts.slice(4).join(' ') || `تحويل من ${fromCode} إلى ${toCode}`;

      const accs = await client.query('SELECT id, code, name, current_balance FROM accounts WHERE code IN ($1, $2)', [fromCode, toCode]);
      const fromAcc = accs.rows.find((a) => a.code === fromCode);
      const toAcc = accs.rows.find((a) => a.code === toCode);

      if (!fromAcc || !toAcc || fromAcc.id === toAcc.id) {
        await client.query('ROLLBACK');
        await sendMessage(chatId, 'تأكد من تحديد حساب مصدر وحساب وجهة مختلفين.');
        return;
      }

      if (Number(fromAcc.current_balance) < amount) {
        await client.query('ROLLBACK');
        await sendMessage(chatId, `رصيد ${fromAcc.name} (${Number(fromAcc.current_balance).toFixed(2)} ج.م) غير كافٍ للتحويل.`);
        return;
      }

      await client.query(
        'INSERT INTO transfers (from_account_id, to_account_id, amount, transfer_reason, month_key, transferred_at) VALUES ($1, $2, $3, $4, $5, NOW())',
        [fromAcc.id, toAcc.id, amount, reason, monthKey]
      );
      await client.query('UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2', [amount, fromAcc.id]);
      await client.query('UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2', [amount, toAcc.id]);

      await client.query('COMMIT');
      await sendMessage(
        chatId,
        `تم تسجيل التحويل (${amount.toFixed(2)} ج.م) — الشهر: ${monthKey}\nمن: ${fromAcc.name} -> إلى: ${toAcc.name}\nالسبب: ${reason}`
      );
      return;
    }

    if (text.startsWith('دخل')) {
      const parts = text.split(/\s+/);
      const amount = parseFloat(parts[1]);
      if (!amount || amount <= 0) {
        await client.query('ROLLBACK');
        await sendMessage(chatId, 'صيغة الدخل: دخل <المبلغ> <الحساب: بنك/كاش/محفظة> <المصدر>');
        return;
      }
      const accCode = detectAccountCode(text);
      const sourceName = parts.slice(3).join(' ') || 'دخل منزل';

      const accRes = await client.query('SELECT id, name FROM accounts WHERE code = $1', [accCode]);
      const acc = accRes.rows[0];

      await client.query(
        'INSERT INTO income_entries (account_id, source_name, amount, month_key, received_at) VALUES ($1, $2, $3, $4, NOW())',
        [acc.id, sourceName, amount, monthKey]
      );
      const upd = await client.query(
        'UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2 RETURNING current_balance',
        [amount, acc.id]
      );

      await client.query('COMMIT');
      await sendMessage(
        chatId,
        `تم تسجيل دخل (${amount.toFixed(2)} ج.م) — الشهر: ${monthKey}\nالمصدر: ${sourceName}\nالحساب: ${acc.name}\nالرصيد الجديد: ${Number(upd.rows[0].current_balance).toFixed(2)} ج.م`
      );
      return;
    }

    await client.query('ROLLBACK');
    await sendMessage(chatId, 'اضغط على زر «➕ تسجيل مصروف» لاختيار الحساب والفئة بالأزرار ثم إدخال المبلغ.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    await sendMessage(chatId, 'حدث خطأ أثناء تنفيذ العملية.');
  } finally {
    client.release();
  }
}

async function pollLoop() {
  try {
    await setupBotCommands();
  } catch (err) {
    console.error('Failed to set commands:', err.message);
  }

  let offset = 0;
  console.log('House expenses bot v2 (interactive wizard) is running...');
  while (true) {
    try {
      const updates = await tgCall('getUpdates', { offset, timeout: 30 });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message) {
          await handleMessage(u.message);
        } else if (u.callback_query) {
          await handleCallbackQuery(u.callback_query);
        }
      }
    } catch (err) {
      console.error('Polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

pollLoop();
