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

const DASHBOARD_TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(`dashboard-v32:${BOT_TOKEN || 'secret'}`)
  .digest();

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

function getMainKeyboard() {
  return {
    keyboard: [
      [{ text: '➕ تسجيل مصروف' }, { text: '💰 تسجيل دخل' }],
      [{ text: '🔄 تحويل بين الحسابات' }, { text: '✏️ تعديل مصروف' }],
      [{ text: '📊 ملخص الشهر' }, { text: '📈 لوحة التحليل' }],
      [{ text: '📅 مصروفات اليوم' }, { text: '💳 الأرصدة' }],
      [{ text: '📜 آخر العمليات' }, { text: '❓ المساعدة' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>لوحة تحليل مصاريف المنزل</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js"></script>
  <style>
    :root {
      --bg: var(--tg-theme-bg-color, #0f172a);
      --card: var(--tg-theme-secondary-bg-color, #1e293b);
      --text: var(--tg-theme-text-color, #f8fafc);
      --muted: var(--tg-theme-hint-color, #94a3b8);
      --accent: var(--tg-theme-button-color, #3b82f6);
      --accent-text: var(--tg-theme-button-text-color, #ffffff);
      --border: rgba(148, 163, 184, 0.16);
      --good: #22c55e;
      --warn: #f59e0b;
      --bad: #ef4444;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Tahoma, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 14px 12px 32px;
      line-height: 1.5;
      -webkit-tap-highlight-color: transparent;
    }

    .container {
      max-width: 680px;
      margin: 0 auto;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 14px;
    }

    .title-wrap h1 {
      font-size: 18px;
      font-weight: 700;
    }

    .title-wrap p {
      font-size: 12px;
      color: var(--muted);
    }

    .month-select {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 14px;
      font-weight: 600;
      outline: none;
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }

    .kpi-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 12px;
    }

    .kpi-label {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 4px;
    }

    .kpi-value {
      font-size: 17px;
      font-weight: 700;
      direction: ltr;
      text-align: right;
    }

    .kpi-sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
    }

    .val-good { color: var(--good); }
    .val-bad { color: var(--bad); }
    .val-warn { color: var(--warn); }

    .tabs {
      display: flex;
      gap: 8px;
      margin-bottom: 12px;
      background: var(--card);
      padding: 5px;
      border-radius: 12px;
      border: 1px solid var(--border);
    }

    .tab-btn {
      flex: 1;
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 13px;
      font-weight: 600;
      padding: 8px 6px;
      border-radius: 9px;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .tab-btn.active {
      background: var(--accent);
      color: var(--accent-text);
    }

    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 14px;
      margin-bottom: 14px;
    }

    .panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
    }

    .panel-title {
      font-size: 15px;
      font-weight: 700;
    }

    .back-btn {
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text);
      border-radius: 8px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    .chart-wrap {
      position: relative;
      max-width: 290px;
      height: 250px;
      margin: 0 auto 10px;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .chart-center {
      position: absolute;
      text-align: center;
      pointer-events: none;
      max-width: 130px;
    }

    .chart-center .cc-label {
      font-size: 11px;
      color: var(--muted);
    }

    .chart-center .cc-val {
      font-size: 15px;
      font-weight: 700;
      direction: ltr;
    }

    .hint {
      text-align: center;
      font-size: 11px;
      color: var(--muted);
      margin-top: 4px;
    }

    table.analysis-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    table.analysis-table th {
      text-align: right;
      font-size: 11px;
      color: var(--muted);
      padding: 6px 4px 8px;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
    }

    table.analysis-table td {
      padding: 10px 4px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }

    table.analysis-table tr:last-child td {
      border-bottom: none;
    }

    tr.clickable {
      cursor: pointer;
    }

    tr.clickable:active {
      opacity: 0.7;
    }

    .dot {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-left: 6px;
      flex-shrink: 0;
    }

    .name-cell {
      display: flex;
      align-items: center;
      font-weight: 600;
    }

    .num-cell {
      direction: ltr;
      text-align: left;
      white-space: nowrap;
      font-weight: 600;
    }

    .bar-bg {
      width: 100%;
      height: 6px;
      background: rgba(148, 163, 184, 0.18);
      border-radius: 99px;
      overflow: hidden;
      margin-top: 5px;
    }

    .bar-fill {
      height: 100%;
      border-radius: 99px;
    }

    .pct-badge {
      font-size: 11px;
      color: var(--muted);
      font-weight: 600;
    }

    .alert-strip {
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.35);
      color: var(--warn);
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 12px;
      margin-bottom: 14px;
    }

    .tx-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding: 9px 0;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }

    .tx-item:last-child { border-bottom: none; }

    .tx-meta {
      font-size: 11px;
      color: var(--muted);
    }

    .status-box {
      text-align: center;
      padding: 36px 16px;
      color: var(--muted);
      font-size: 14px;
    }

    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title-wrap">
        <h1>📊 تحليل مصاريف المنزل</h1>
        <p id="subDate">جاري التحميل...</p>
      </div>
      <select id="monthSelect" class="month-select hidden"></select>
    </div>

    <div id="loadingBox" class="panel status-box">جاري تحميل بيانات الشهر من قاعدة البيانات...</div>
    <div id="errorBox" class="panel status-box hidden"></div>

    <div id="mainContent" class="hidden">
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">إجمالي المصروفات</div>
          <div class="kpi-value" id="kpiExpenses">0.00</div>
          <div class="kpi-sub" id="kpiExpSub">0 عمليات</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">الدخل التشغيلي</div>
          <div class="kpi-value val-good" id="kpiIncome">0.00</div>
          <div class="kpi-sub" id="kpiIncSub">0 عمليات</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">صافي الفائض / العجز</div>
          <div class="kpi-value" id="kpiSurplus">0.00</div>
          <div class="kpi-sub" id="kpiSavingsRate">نسبة الادخار: 0%</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">السيولة التشغيلية الحالية</div>
          <div class="kpi-value" id="kpiLiquidity">0.00</div>
          <div class="kpi-sub" id="kpiSavingsBox">المدخرات: 0.00</div>
        </div>
      </div>

      <div id="leakAlert" class="alert-strip hidden"></div>

      <div class="tabs">
        <button class="tab-btn active" data-tab="categories">🏷️ الفئات</button>
        <button class="tab-btn" data-tab="types">🧭 نوع الصرف</button>
        <button class="tab-btn" data-tab="accounts">💳 الحسابات</button>
      </div>

      <div id="chartPanel" class="panel">
        <div class="panel-header">
          <div class="panel-title" id="chartTitle">توزيع المصروفات حسب الفئة</div>
          <button id="drillBackBtn" class="back-btn hidden">⬅️ كل الفئات</button>
        </div>
        <div class="chart-wrap">
          <canvas id="donutChart"></canvas>
          <div id="svgFallback" class="hidden"></div>
          <div class="chart-center">
            <div class="cc-label" id="centerLabel">الإجمالي</div>
            <div class="cc-val" id="centerValue">0 ج.م</div>
          </div>
        </div>
        <div class="hint" id="chartHint">اضغط على أي شريحة في الدائرة أو صف في الجدول لعرض تفصيل البنود (كهرباء، غاز، مياه...)</div>
      </div>

      <div class="panel">
        <div class="panel-header">
          <div class="panel-title" id="tableTitle">جدول التحليل التفصيلي</div>
        </div>
        <div id="tableWrap"></div>
      </div>

      <div id="itemsPanel" class="panel hidden">
        <div class="panel-header">
          <div class="panel-title" id="itemsTitle">العمليات المسجلة في هذه الفئة</div>
        </div>
        <div id="itemsList"></div>
      </div>
    </div>
  </div>

  <script>
    (function () {
      var tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
      if (tg) {
        tg.ready();
        tg.expand();
      }

      var PALETTE = [
        '#3b82f6', '#10b981', '#f59e0b', '#ef4444',
        '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16',
        '#f97316', '#6366f1', '#14b8a6', '#e11d48'
      ];

      var state = {
        data: null,
        tab: 'categories',
        selectedCategory: null,
        chart: null
      };

      var params = new URLSearchParams(window.location.search);
      var initialMonth = params.get('month') || '';
      var urlToken = params.get('t') || '';

      function fmt(n) {
        var num = Number(n || 0);
        return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ج.م';
      }

      function esc(str) {
        return String(str || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      function showError(msg) {
        document.getElementById('loadingBox').classList.add('hidden');
        document.getElementById('mainContent').classList.add('hidden');
        var eb = document.getElementById('errorBox');
        eb.textContent = msg;
        eb.classList.remove('hidden');
      }

      function fetchAnalytics(monthKey) {
        document.getElementById('loadingBox').classList.remove('hidden');
        document.getElementById('errorBox').classList.add('hidden');
        document.getElementById('mainContent').classList.add('hidden');

        var qs = new URLSearchParams();
        if (monthKey) qs.set('month', monthKey);
        if (urlToken) qs.set('t', urlToken);

        var headers = {};
        if (tg && tg.initData) {
          headers['X-Telegram-Init-Data'] = tg.initData;
        }

        fetch('/api/analytics?' + qs.toString(), { headers: headers })
          .then(function (res) {
            return res.json().then(function (body) {
              if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
              return body;
            });
          })
          .then(function (payload) {
            state.data = payload;
            state.selectedCategory = null;
            renderMonthSelect(payload.availableMonths, payload.monthKey);
            renderKPIs(payload);
            renderActiveView();
            document.getElementById('loadingBox').classList.add('hidden');
            document.getElementById('mainContent').classList.remove('hidden');
          })
          .catch(function (err) {
            showError('تعذر تحميل البيانات: ' + err.message);
          });
      }

      function renderMonthSelect(months, activeMonth) {
        var sel = document.getElementById('monthSelect');
        sel.classList.remove('hidden');
        sel.innerHTML = '';
        (months || [activeMonth]).forEach(function (m) {
          var opt = document.createElement('option');
          opt.value = m;
          opt.textContent = m;
          if (m === activeMonth) opt.selected = true;
          sel.appendChild(opt);
        });
      }

      function renderKPIs(d) {
        var s = d.summary;
        document.getElementById('subDate').textContent = 'شهر ' + d.monthKey + ' • توقيت القاهرة';
        document.getElementById('kpiExpenses').textContent = fmt(s.totalExpenses);
        var avgTxt = s.dailyAvg !== null ? (' • متوسط ' + fmt(s.dailyAvg) + '/يوم') : '';
        document.getElementById('kpiExpSub').textContent = s.expCount + ' عملية' + avgTxt;

        document.getElementById('kpiIncome').textContent = fmt(s.totalIncome);
        document.getElementById('kpiIncSub').textContent = s.incCount + ' عملية دخل';

        var surEl = document.getElementById('kpiSurplus');
        surEl.textContent = fmt(s.netSurplus);
        surEl.className = 'kpi-value ' + (s.netSurplus >= 0 ? 'val-good' : 'val-bad');
        document.getElementById('kpiSavingsRate').textContent = 'نسبة الادخار: ' + s.savingsRate + '%';

        document.getElementById('kpiLiquidity').textContent = fmt(s.operationalTotal);
        document.getElementById('kpiSavingsBox').textContent = 'المدخرات: ' + fmt(s.savingsTotal);

        var leakEl = document.getElementById('leakAlert');
        if (s.leakCount > 0) {
          leakEl.textContent = '⚠️ تسريبات مالية صغيرة محتملة هذا الشهر: ' + s.leakCount + ' عمليات بإجمالي ' + fmt(s.leakTotal);
          leakEl.classList.remove('hidden');
        } else {
          leakEl.classList.add('hidden');
        }
      }

      function renderSvgFallback(labels, values, colors) {
        var fb = document.getElementById('svgFallback');
        var canvas = document.getElementById('donutChart');
        canvas.classList.add('hidden');
        fb.classList.remove('hidden');

        var total = values.reduce(function (a, b) { return a + b; }, 0);
        if (total <= 0) {
          fb.innerHTML = '<div class="status-box">لا توجد بيانات للعرض</div>';
          return;
        }

        var r = 82;
        var circ = 2 * Math.PI * r;
        var offset = 0;
        var circles = '';
        for (var i = 0; i < values.length; i++) {
          var frac = values[i] / total;
          var dash = frac * circ;
          circles += '<circle cx="110" cy="110" r="' + r + '" fill="transparent" stroke="' + colors[i] +
            '" stroke-width="34" stroke-dasharray="' + dash + ' ' + (circ - dash) +
            '" stroke-dashoffset="' + (-offset) + '" transform="rotate(-90 110 110)"></circle>';
          offset += dash;
        }
        fb.innerHTML = '<svg width="220" height="220" viewBox="0 0 220 220">' + circles + '</svg>';
      }

      function renderDonut(labels, values, colors, centerLabel, centerVal, onSliceClick) {
        document.getElementById('centerLabel').textContent = centerLabel;
        document.getElementById('centerValue').textContent = centerVal;

        if (state.chart) {
          state.chart.destroy();
          state.chart = null;
        }

        if (typeof window.Chart === 'undefined') {
          renderSvgFallback(labels, values, colors);
          return;
        }

        document.getElementById('svgFallback').classList.add('hidden');
        var canvas = document.getElementById('donutChart');
        canvas.classList.remove('hidden');

        state.chart = new window.Chart(canvas.getContext('2d'), {
          type: 'doughnut',
          data: {
            labels: labels,
            datasets: [{
              data: values,
              backgroundColor: colors,
              borderColor: 'rgba(15, 23, 42, 0.45)',
              borderWidth: 2,
              hoverOffset: 8
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '62%',
            onClick: function (evt, elements) {
              if (onSliceClick && elements && elements.length > 0) {
                onSliceClick(elements[0].index);
              }
            },
            plugins: {
              legend: { display: false },
              tooltip: {
                rtl: true,
                callbacks: {
                  label: function (ctx) {
                    var sum = ctx.dataset.data.reduce(function (a, b) { return a + b; }, 0);
                    var pct = sum > 0 ? ((ctx.parsed / sum) * 100).toFixed(1) : '0.0';
                    return ' ' + ctx.label + ': ' + fmt(ctx.parsed) + ' (' + pct + '%)';
                  }
                }
              }
            }
          }
        });
      }

      function renderActiveView() {
        var d = state.data;
        if (!d) return;

        var backBtn = document.getElementById('drillBackBtn');
        var chartPanel = document.getElementById('chartPanel');
        var itemsPanel = document.getElementById('itemsPanel');
        var hint = document.getElementById('chartHint');

        if (state.tab === 'categories') {
          if (d.categories.length === 0) {
            chartPanel.classList.add('hidden');
            itemsPanel.classList.add('hidden');
            document.getElementById('tableTitle').textContent = 'توزيع المصروفات';
            document.getElementById('tableWrap').innerHTML = '<div class="status-box">لا توجد مصروفات مسجلة في شهر ' + esc(d.monthKey) + ' حتى الآن.</div>';
            return;
          }

          chartPanel.classList.remove('hidden');

          if (state.selectedCategory) {
            var cat = state.selectedCategory;
            backBtn.classList.remove('hidden');
            document.getElementById('chartTitle').textContent = 'تفصيل: ' + cat.category_name;
            document.getElementById('tableTitle').textContent = 'بنود فئة «' + cat.category_name + '»';
            hint.textContent = 'تفصيل دقيق لكل بند داخل هذه الفئة';

            var sLabels = cat.sorts.map(function (x) { return x.sort_name; });
            var sVals = cat.sorts.map(function (x) { return x.total; });
            var sColors = cat.sorts.map(function (_, i) { return PALETTE[i % PALETTE.length]; });

            renderDonut(sLabels, sVals, sColors, cat.category_name, fmt(cat.total), null);

            var rowsHtml = cat.sorts.map(function (s, i) {
              var col = PALETTE[i % PALETTE.length];
              return '<tr>' +
                '<td><div class="name-cell"><span class="dot" style="background:' + col + '"></span>' + esc(s.sort_name) + '</div>' +
                '<div class="bar-bg"><div class="bar-fill" style="width:' + Math.min(100, s.pct) + '%;background:' + col + '"></div></div></td>' +
                '<td style="text-align:center">' + s.count + '</td>' +
                '<td class="num-cell">' + fmt(s.total) + '<div class="pct-badge">' + s.pct.toFixed(1) + '%</div></td>' +
                '</tr>';
            }).join('');

            document.getElementById('tableWrap').innerHTML =
              '<table class="analysis-table"><thead><tr><th>البند التفصيلي</th><th style="text-align:center">العدد</th><th style="text-align:left">المبلغ / النسبة</th></tr></thead><tbody>' +
              rowsHtml + '</tbody></table>';

            itemsPanel.classList.remove('hidden');
            document.getElementById('itemsTitle').textContent = 'آخر العمليات داخل «' + cat.category_name + '» (' + cat.items.length + ')';
            document.getElementById('itemsList').innerHTML = cat.items.map(function (it) {
              return '<div class="tx-item">' +
                '<div><strong>' + esc(it.item_name) + '</strong><div class="tx-meta">' + esc(it.date) + ' • ' + esc(it.sort_name) + ' • ' + esc(it.account_name) + '</div></div>' +
                '<div class="num-cell">' + fmt(it.amount) + '</div>' +
                '</div>';
            }).join('');
          } else {
            backBtn.classList.add('hidden');
            itemsPanel.classList.add('hidden');
            document.getElementById('chartTitle').textContent = 'توزيع المصروفات حسب الفئة';
            document.getElementById('tableTitle').textContent = 'جدول التحليل حسب الفئة (اضغط للتفصيل)';
            hint.textContent = 'اضغط على أي شريحة في الدائرة أو صف في الجدول لعرض تفصيل البنود (كهرباء، غاز، مياه...)';

            var labels = d.categories.map(function (c) { return c.category_name; });
            var vals = d.categories.map(function (c) { return c.total; });
            var colors = d.categories.map(function (_, i) { return PALETTE[i % PALETTE.length]; });

            renderDonut(labels, vals, colors, 'إجمالي الصرف', fmt(d.summary.totalExpenses), function (idx) {
              if (d.categories[idx]) {
                state.selectedCategory = d.categories[idx];
                renderActiveView();
              }
            });

            var html = d.categories.map(function (c, i) {
              var col = PALETTE[i % PALETTE.length];
              return '<tr class="clickable" data-cat-idx="' + i + '">' +
                '<td><div class="name-cell"><span class="dot" style="background:' + col + '"></span>' + esc(c.category_name) + ' ▾</div>' +
                '<div class="bar-bg"><div class="bar-fill" style="width:' + Math.min(100, c.pct) + '%;background:' + col + '"></div></div></td>' +
                '<td style="text-align:center">' + c.count + '</td>' +
                '<td class="num-cell">' + fmt(c.total) + '<div class="pct-badge">' + c.pct.toFixed(1) + '%</div></td>' +
                '</tr>';
            }).join('');

            document.getElementById('tableWrap').innerHTML =
              '<table class="analysis-table"><thead><tr><th>الفئة الرئيسية</th><th style="text-align:center">العدد</th><th style="text-align:left">المبلغ / النسبة</th></tr></thead><tbody>' +
              html + '</tbody></table>';

            document.querySelectorAll('tr[data-cat-idx]').forEach(function (tr) {
              tr.addEventListener('click', function () {
                var idx = parseInt(tr.getAttribute('data-cat-idx'), 10);
                if (d.categories[idx]) {
                  state.selectedCategory = d.categories[idx];
                  renderActiveView();
                }
              });
            });
          }
          return;
        }

        if (state.tab === 'types') {
          backBtn.classList.add('hidden');
          itemsPanel.classList.add('hidden');
          if (d.byExpenseType.length === 0) {
            chartPanel.classList.add('hidden');
            document.getElementById('tableTitle').textContent = 'التحليل حسب نوع الصرف';
            document.getElementById('tableWrap').innerHTML = '<div class="status-box">لا توجد مصروفات مسجلة في هذا الشهر.</div>';
            return;
          }

          chartPanel.classList.remove('hidden');
          document.getElementById('chartTitle').textContent = 'أساسي أم كمالي؟ (توزيع نوع الصرف)';
          document.getElementById('tableTitle').textContent = 'جدول مقارنة الأساسيات والكماليات';
          hint.textContent = 'يساعدك على مراقبة نسبة الكماليات والطوارئ مقابل الأساسيات';

          var tLabels = d.byExpenseType.map(function (t) { return t.label; });
          var tVals = d.byExpenseType.map(function (t) { return t.total; });
          var tColors = d.byExpenseType.map(function (_, i) { return PALETTE[i % PALETTE.length]; });

          renderDonut(tLabels, tVals, tColors, 'إجمالي الصرف', fmt(d.summary.totalExpenses), null);

          var tHtml = d.byExpenseType.map(function (t, i) {
            var col = PALETTE[i % PALETTE.length];
            return '<tr>' +
              '<td><div class="name-cell"><span class="dot" style="background:' + col + '"></span>' + esc(t.label) + '</div>' +
              '<div class="bar-bg"><div class="bar-fill" style="width:' + Math.min(100, t.pct) + '%;background:' + col + '"></div></div></td>' +
              '<td style="text-align:center">' + t.count + '</td>' +
              '<td class="num-cell">' + fmt(t.total) + '<div class="pct-badge">' + t.pct.toFixed(1) + '%</div></td>' +
              '</tr>';
          }).join('');

          document.getElementById('tableWrap').innerHTML =
            '<table class="analysis-table"><thead><tr><th>نوع الصرف</th><th style="text-align:center">العدد</th><th style="text-align:left">المبلغ / النسبة</th></tr></thead><tbody>' +
            tHtml + '</tbody></table>';
          return;
        }

        if (state.tab === 'accounts') {
          backBtn.classList.add('hidden');
          itemsPanel.classList.add('hidden');
          chartPanel.classList.remove('hidden');
          document.getElementById('chartTitle').textContent = 'توزيع أرصدة الحسابات الحالية';
          document.getElementById('tableTitle').textContent = 'أرصدة السيولة والمدخرات';
          hint.textContent = 'إجمالي التحويلات الداخلية هذا الشهر: ' + fmt(d.summary.totalTransfers) + ' (' + d.summary.trCount + ' عمليات)';

          var positiveAccs = d.accounts.filter(function (a) { return a.current_balance > 0; });
          var aLabels = positiveAccs.map(function (a) { return a.name; });
          var aVals = positiveAccs.map(function (a) { return a.current_balance; });
          var aColors = positiveAccs.map(function (_, i) { return PALETTE[i % PALETTE.length]; });

          renderDonut(aLabels, aVals, aColors, 'إجمالي الأرصدة', fmt(d.summary.grandTotal), null);

          var aHtml = d.accounts.map(function (a, i) {
            var col = PALETTE[i % PALETTE.length];
            var tag = a.include_in_monthly_spend ? 'تشغيلي' : 'مدخرات';
            var pct = d.summary.grandTotal > 0 && a.current_balance > 0
              ? ((a.current_balance / d.summary.grandTotal) * 100)
              : 0;
            return '<tr>' +
              '<td><div class="name-cell"><span class="dot" style="background:' + col + '"></span>' + esc(a.name) + '</div>' +
              '<div class="pct-badge">' + tag + '</div></td>' +
              '<td class="num-cell">' + fmt(a.current_balance) + '<div class="pct-badge">' + pct.toFixed(1) + '%</div></td>' +
              '</tr>';
          }).join('');

          document.getElementById('tableWrap').innerHTML =
            '<table class="analysis-table"><thead><tr><th>الحساب</th><th style="text-align:left">الرصيد الحالي</th></tr></thead><tbody>' +
            aHtml + '</tbody></table>';
        }
      }

      document.getElementById('monthSelect').addEventListener('change', function (e) {
        fetchAnalytics(e.target.value);
      });

      document.getElementById('drillBackBtn').addEventListener('click', function () {
        state.selectedCategory = null;
        renderActiveView();
      });

      document.querySelectorAll('.tab-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
          btn.classList.add('active');
          state.tab = btn.getAttribute('data-tab');
          state.selectedCategory = null;
          renderActiveView();
        });
      });

      fetchAnalytics(initialMonth);
    })();
  </script>
</body>
</html>
`;

/* =========================================================
   توقيع وتحقق صلاحيات Telegram Mini App (HMAC-SHA256)
   ========================================================= */

function createDashboardToken(chatId, ttlDays = 7) {
  const exp = Math.floor(Date.now() / 1000) + ttlDays * 86400;
  const payload = `${chatId}.${exp}`;
  const sig = crypto
    .createHmac('sha256', DASHBOARD_TOKEN_SECRET)
    .update(payload)
    .digest('hex')
    .slice(0, 32);
  return `${payload}.${sig}`;
}

function verifyDashboardToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [chatId, expStr, sig] = parts;
  const exp = parseInt(expStr, 10);
  if (!chatId || !exp || exp < Math.floor(Date.now() / 1000)) return null;

  const expected = crypto
    .createHmac('sha256', DASHBOARD_TOKEN_SECRET)
    .update(`${chatId}.${expStr}`)
    .digest('hex')
    .slice(0, 32);

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return chatId;
}

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== 'string') return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = parseInt(params.get('auth_date') || '0', 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || Math.abs(nowSec - authDate) > 86400) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== 'hash') pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const a = Buffer.from(hash, 'utf8');
  const b = Buffer.from(computedHash, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const userObj = JSON.parse(params.get('user') || '{}');
    return userObj?.id ? String(userObj.id) : null;
  } catch {
    return null;
  }
}

function buildDashboardUrl(chatId, monthKey = null, ttlDays = 365) {
  if (!WEBHOOK_BASE_URL.startsWith('https://')) return null;
  const qs = new URLSearchParams();
  if (monthKey) qs.set('month', monthKey);
  if (chatId) qs.set('t', createDashboardToken(chatId, ttlDays));
  const queryStr = qs.toString();
  return `${WEBHOOK_BASE_URL}/dashboard${queryStr ? `?${queryStr}` : ''}`;
}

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
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS quick_items TEXT[] DEFAULT ARRAY[]::TEXT[]');
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS require_note BOOLEAN DEFAULT FALSE');
    await pool.query('ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE');
    await pool.query('UPDATE categories SET is_active = TRUE WHERE is_active IS NULL');

    await pool.query(
      `UPDATE categories
       SET is_active = FALSE
       WHERE category_name = 'الفواتير والمرافق والاتصالات'
         AND sort_name IN ('مرافق أساسية (كهرباء/غاز/مياه)', 'اتصالات وإنترنت منزلي')`
    );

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
        console.error(`Migration row warning (${sortName}):`, rowErr.message);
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
    console.log('Database migration v3.3 verified successfully.');
    return true;
  } catch (err) {
    console.error('Migration v3.3 failed:', err.message);
    return false;
  }
}

/* =========================================================
   بيانات الـ Mini App التحليلية (/api/analytics)
   ========================================================= */

async function buildMonthlyAnalytics(requestedMonthKey = null) {
  await ensureMigrated();
  const nowParts = getCairoNowParts();
  const monthKey = requestedMonthKey && /^\d{4}-\d{2}$/.test(requestedMonthKey)
    ? requestedMonthKey
    : nowParts.monthKey;
  const isCurrentMonth = monthKey === nowParts.monthKey;

  const [monthsRes, incRes, expRes, trRes, leakRes, accRes, catSortRes, typeRes, itemsRes] = await Promise.all([
    pool.query(`
      SELECT DISTINCT month_key FROM (
        SELECT month_key FROM expenses
        UNION
        SELECT month_key FROM income_entries
        UNION
        SELECT month_key FROM transfers
      ) m
      WHERE month_key IS NOT NULL
      ORDER BY month_key DESC
    `),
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
      `SELECT COALESCE(SUM(amount), 0) AS leak_total, COUNT(*) AS leak_count
       FROM expenses
       WHERE month_key = $1 AND is_leak_candidate = TRUE`,
      [monthKey]
    ),
    pool.query('SELECT code, name, current_balance, include_in_monthly_spend FROM accounts ORDER BY id'),
    pool.query(
      `SELECT c.category_name, c.sort_name, SUM(e.amount) AS total, COUNT(*) AS cnt
       FROM expenses e
       JOIN categories c ON c.id = e.category_id
       WHERE e.month_key = $1
       GROUP BY c.category_name, c.sort_name
       ORDER BY total DESC`,
      [monthKey]
    ),
    pool.query(
      `SELECT e.expense_type, SUM(e.amount) AS total, COUNT(*) AS cnt
       FROM expenses e
       WHERE e.month_key = $1
       GROUP BY e.expense_type
       ORDER BY total DESC`,
      [monthKey]
    ),
    pool.query(
      `SELECT e.id, e.amount, e.item_name, e.spent_at, c.category_name, c.sort_name, a.name AS account_name
       FROM expenses e
       JOIN categories c ON c.id = e.category_id
       JOIN accounts a ON a.id = e.account_id
       WHERE e.month_key = $1
       ORDER BY e.spent_at DESC, e.id DESC
       LIMIT 200`,
      [monthKey]
    ),
  ]);

  const monthSet = new Set(monthsRes.rows.map((r) => r.month_key));
  monthSet.add(nowParts.monthKey);
  monthSet.add(monthKey);
  const availableMonths = Array.from(monthSet).sort((a, b) => (a < b ? 1 : -1));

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

  let operationalTotal = 0;
  let savingsTotal = 0;
  const accounts = accRes.rows.map((a) => {
    const bal = Number(a.current_balance);
    if (a.include_in_monthly_spend) operationalTotal += bal;
    else savingsTotal += bal;
    return {
      code: a.code,
      name: a.name,
      current_balance: bal,
      include_in_monthly_spend: Boolean(a.include_in_monthly_spend),
    };
  });

  const catMap = new Map();
  for (const row of catSortRes.rows) {
    const cName = row.category_name;
    const sTotal = Number(row.total);
    const sCount = Number(row.cnt);
    if (!catMap.has(cName)) {
      catMap.set(cName, { category_name: cName, total: 0, count: 0, pct: 0, sorts: [], items: [] });
    }
    const entry = catMap.get(cName);
    entry.total += sTotal;
    entry.count += sCount;
    entry.sorts.push({ sort_name: row.sort_name, total: sTotal, count: sCount, pct: 0 });
  }

  for (const it of itemsRes.rows) {
    const entry = catMap.get(it.category_name);
    if (entry && entry.items.length < 30) {
      entry.items.push({
        id: it.id,
        item_name: it.item_name,
        sort_name: it.sort_name,
        amount: Number(it.amount),
        date: getDateKey(new Date(it.spent_at)),
        account_name: it.account_name,
      });
    }
  }

  const categories = Array.from(catMap.values())
    .sort((a, b) => b.total - a.total)
    .map((c) => {
      c.pct = totalExpenses > 0 ? (c.total / totalExpenses) * 100 : 0;
      c.sorts.sort((a, b) => b.total - a.total);
      c.sorts.forEach((s) => {
        s.pct = c.total > 0 ? (s.total / c.total) * 100 : 0;
      });
      return c;
    });

  const byExpenseType = typeRes.rows.map((t) => {
    const val = Number(t.total);
    return {
      type: t.expense_type,
      label: formatExpenseType(t.expense_type),
      total: val,
      count: Number(t.cnt),
      pct: totalExpenses > 0 ? (val / totalExpenses) * 100 : 0,
    };
  });

  return {
    monthKey,
    availableMonths,
    summary: {
      totalIncome,
      incCount,
      totalExpenses,
      expCount,
      totalTransfers,
      trCount,
      netSurplus,
      savingsRate,
      dailyAvg,
      leakTotal,
      leakCount,
      operationalTotal,
      savingsTotal,
      grandTotal: operationalTotal + savingsTotal,
    },
    categories,
    byExpenseType,
    accounts,
  };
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

function shiftCairoDateKey(daysOffset = 0) {
  const now = getCairoNowParts();
  const dt = new Date(
    Date.UTC(parseInt(now.year, 10), parseInt(now.month, 10) - 1, parseInt(now.day, 10) + Number(daysOffset || 0), 12, 0, 0)
  );
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildCairoTimestampForDateKey(dateKey = null) {
  const todayKey = getDateKey();
  const finalDateKey = dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : todayKey;
  const monthKey = finalDateKey.slice(0, 7);

  if (finalDateKey === todayKey) {
    return {
      dateKey: finalDateKey,
      monthKey,
      timestampIso: new Date().toISOString(),
      isToday: true,
    };
  }

  const [y, m, d] = finalDateKey.split('-').map((n) => parseInt(n, 10));
  // 10:00 UTC = 12:00 (شتاء) أو 13:00 (صيف) بتوقيت القاهرة، لضمان ثبات اليوم تماماً في جميع الفصول
  const middayUtc = new Date(Date.UTC(y, m - 1, d, 10, 0, 0));
  return {
    dateKey: finalDateKey,
    monthKey,
    timestampIso: middayUtc.toISOString(),
    isToday: false,
  };
}

function formatDateBadge(dateKey = null) {
  const today = shiftCairoDateKey(0);
  const effective = dateKey || today;
  if (effective === today) return `اليوم (${effective})`;
  if (effective === shiftCairoDateKey(-1)) return `أمس (${effective})`;
  if (effective === shiftCairoDateKey(-2)) return `أول أمس (${effective})`;
  return effective;
}

function validateCalendarDateKey(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return { dateKey: null, error: 'صيغة التاريخ غير صالحة.' };
  }
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { dateKey: null, error: 'تأكد من صحة اليوم والشهر والسنة.' };
  }
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return { dateKey: null, error: 'هذا التاريخ غير موجود في التقويم.' };
  }
  const key = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (key > getDateKey()) {
    return { dateKey: null, error: 'لا يمكن تسجيل عملية بتاريخ مستقبلي.' };
  }
  return { dateKey: key, error: null };
}

function extractDateFromText(rawText, allowTodayWord = false) {
  const normalized = normalizeNumerals(rawText || '').trim();
  if (!normalized) return { dateKey: null, error: null, cleanedText: '' };

  const stripMatch = (str, matchObj) => {
    const before = str.slice(0, matchObj.index);
    const after = str.slice(matchObj.index + matchObj[0].length);
    return `${before} ${after}`.replace(/\s+/g, ' ').trim();
  };

  // 1) YYYY-MM-DD أو YYYY/MM/DD
  let m = normalized.match(/(?:^|\s)(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?=\s|$)/);
  if (m) {
    const check = validateCalendarDateKey(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    return { dateKey: check.dateKey, error: check.error, cleanedText: stripMatch(normalized, m) };
  }

  // 2) DD/MM/YYYY أو DD-MM-YYYY
  m = normalized.match(/(?:^|\s)(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?=\s|$)/);
  if (m) {
    const check = validateCalendarDateKey(parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10));
    return { dateKey: check.dateKey, error: check.error, cleanedText: stripMatch(normalized, m) };
  }

  // 3) DD/MM أو DD-MM (استنتاج السنة تلقائياً، مع معالجة بداية السنة الميلادية عند إدخال ديسمبر)
  m = normalized.match(/(?:^|\s)(\d{1,2})[\/\-](\d{1,2})(?=\s|$)/);
  if (m) {
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const now = getCairoNowParts();
    let year = parseInt(now.year, 10);
    let check = validateCalendarDateKey(year, month, day);
    if (check.error === 'لا يمكن تسجيل عملية بتاريخ مستقبلي.') {
      const prevCheck = validateCalendarDateKey(year - 1, month, day);
      if (prevCheck.dateKey) {
        const diffDays = Math.round(
          (new Date(`${getDateKey()}T12:00:00Z`) - new Date(`${prevCheck.dateKey}T12:00:00Z`)) / 86400000
        );
        if (diffDays >= 0 && diffDays <= 180) {
          check = prevCheck;
        }
      }
    }
    return { dateKey: check.dateKey, error: check.error, cleanedText: stripMatch(normalized, m) };
  }

  // 4) عبارات نسبية بالعربية: أول أمس / من يومين / من X أيام / أمس
  m = normalized.match(/(?:^|\s)(?:أول|اول)\s*(?:أمس|امس|إمبارح|امبارح)(?=\s|$)/);
  if (m) {
    return { dateKey: shiftCairoDateKey(-2), error: null, cleanedText: stripMatch(normalized, m) };
  }

  m = normalized.match(/(?:^|\s)(?:من|قبل)\s*يومين(?=\s|$)/);
  if (m) {
    return { dateKey: shiftCairoDateKey(-2), error: null, cleanedText: stripMatch(normalized, m) };
  }

  m = normalized.match(/(?:^|\s)(?:من|قبل)\s*(\d{1,3})\s*(?:أيام|ايام|يوم)(?=\s|$)/);
  if (m) {
    const days = parseInt(m[1], 10);
    if (days < 1 || days > 365) {
      return { dateKey: null, error: 'عدد الأيام يجب أن يكون بين 1 و 365 يوماً.', cleanedText: normalized };
    }
    return { dateKey: shiftCairoDateKey(-days), error: null, cleanedText: stripMatch(normalized, m) };
  }

  m = normalized.match(/(?:^|\s)(?:البارحة|أمس|امس|إمبارح|امبارح)(?=\s|$)/);
  if (m) {
    return { dateKey: shiftCairoDateKey(-1), error: null, cleanedText: stripMatch(normalized, m) };
  }

  if (allowTodayWord) {
    m = normalized.match(/(?:^|\s)(?:اليوم|النهارده|النهاردة)(?=\s|$)/);
    if (m) {
      return { dateKey: shiftCairoDateKey(0), error: null, cleanedText: stripMatch(normalized, m) };
    }
  }

  return { dateKey: null, error: null, cleanedText: normalized };
}

function extractAmountDateAndNote(rawText) {
  const { dateKey, error: dateError, cleanedText } = extractDateFromText(rawText, false);
  const { amount, note } = extractAmountAndNote(cleanedText);
  return { amount, note, dateKey, dateError };
}

function buildWizardDateKeyboard(selectedDateKey = null) {
  const today = shiftCairoDateKey(0);
  const yest = shiftCairoDateKey(-1);
  const dayBefore = shiftCairoDateKey(-2);
  const active = selectedDateKey || today;
  const isCustom = active !== today && active !== yest && active !== dayBefore;

  return {
    inline_keyboard: [
      [
        { text: `${active === today ? '✅ ' : ''}اليوم`, callback_data: 'wiz_date:0' },
        { text: `${active === yest ? '✅ ' : ''}أمس`, callback_data: 'wiz_date:-1' },
        { text: `${active === dayBefore ? '✅ ' : ''}أول أمس`, callback_data: 'wiz_date:-2' },
      ],
      [
        { text: `${isCustom ? '✅ ' : '📅 '}تاريخ آخر`, callback_data: 'wiz_date:custom' },
        { text: '❌ إلغاء', callback_data: 'wiz_cancel' },
      ],
    ],
  };
}

async function renderWizardAmountPrompt(chatId, messageId, session) {
  const dateBadge = formatDateBadge(session.dateKey);
  const replyMarkup = buildWizardDateKeyboard(session.dateKey);

  if (session.step === 'WAIT_EXPENSE_AMOUNT') {
    const lines = [
      `الحساب: ${accountLabel(session.accCode)}`,
      `البند: ${session.categoryName} -> ${session.sortName}`,
      `📅 التاريخ: ${dateBadge}`,
    ];
    if (session.selectedItem) {
      lines.push(`الصنف: ${session.selectedItem}`);
      lines.push(
        '',
        'الخطوة الأخيرة — اكتب المبلغ بالأرقام الآن (ويمكنك إضافة ملاحظة أو تاريخ مثل: 250 أو 250 أمس أو 250 11/12):'
      );
    } else if (session.requireNote) {
      lines.push('', '⚠️ هذا البند يتطلب وصفاً واضحاً حتى لا تبقى العملية مجهولة.');
      lines.push('اكتب المبلغ وبجانبه وصف الصنف الآن (مثال: 350 تغيير خلاط المطبخ أو 350 أمس سباك):');
    } else {
      lines.push(
        '',
        'الخطوة الأخيرة — اكتب المبلغ بالأرقام الآن (ومعاه الصنف أو التاريخ اختيارياً، مثل: 150 أو 150 أمس طماطم):'
      );
    }
    await editOrSend(chatId, messageId, lines.join('\n'), replyMarkup);
    return;
  }

  if (session.step === 'WAIT_INCOME_AMOUNT') {
    const lines = [
      `الحساب: ${accountLabel(session.accCode)}`,
      `📅 التاريخ: ${dateBadge}`,
    ];
    if (session.sourceName) {
      lines.push(`المصدر: ${session.sourceName}`);
      lines.push('', 'الخطوة 3 من 3 — اكتب مبلغ الدخل بالأرقام الآن (مثل: 5000 أو 5000 أمس):');
    } else {
      lines.push('', 'الخطوة 3 من 3 — اكتب مبلغ الدخل وبجانبه اسم المصدر الآن (مثل: 3500 عمولة تصميم):');
    }
    await editOrSend(chatId, messageId, lines.join('\n'), replyMarkup);
    return;
  }

  if (session.step === 'WAIT_TRANSFER_AMOUNT') {
    const lines = [
      `من: ${accountLabel(session.fromCode)}`,
      `إلى: ${accountLabel(session.toCode)}`,
      `📅 التاريخ: ${dateBadge}`,
      '',
      'الخطوة 3 من 3 — اكتب مبلغ التحويل بالأرقام الآن (ومعاه السبب أو التاريخ اختيارياً، مثل: 2000 أمس مصروف البيت):',
    ];
    await editOrSend(chatId, messageId, lines.join('\n'), replyMarkup);
  }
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
    reply_markup: getMainKeyboard(chatId),
    ...extra,
  });
}

async function setupBotCommands() {
  await tgCall('setMyCommands', {
    commands: [
      { command: 'new', description: 'تسجيل مصروف جديد بالأزرار التفصيلية' },
      { command: 'edit', description: 'تعديل أو إعادة تصنيف أو تغيير تاريخ مصروف' },
      { command: 'dashboard', description: 'فتح لوحة التحليل التفاعلية (دائرة + جدول)' },
      { command: 'summary', description: 'ملخص الشهر مع التفصيل (أو /summary 2026-12)' },
      { command: 'income', description: 'تسجيل دخل جديد بالأزرار' },
      { command: 'transfer', description: 'تحويل بين الحسابات بالأزرار' },
      { command: 'today', description: 'عرض مصروفات اليوم الحالي' },
      { command: 'balances', description: 'عرض أرصدة الحسابات والسيولة والمدخرات' },
      { command: 'history', description: 'عرض آخر 10 عمليات مسجلة' },
      { command: 'myid', description: 'عرض رقم المعرّف الخاص بك (لحماية البوت)' },
      { command: 'start', description: 'بدء التشغيل وعرض دليل الاستخدام' },
    ],
  });

  // تفعيل زر القائمة الجانبي الرسمي (Menu Button) لفتح لوحة التحليل بضغطة واحدة بتوقيع Telegram initData
  if (WEBHOOK_BASE_URL.startsWith('https://')) {
    try {
      await tgCall('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: '📊 التحليل',
          web_app: { url: `${WEBHOOK_BASE_URL}/dashboard` },
        },
      });
    } catch (err) {
      console.error('Failed to set chat menu button:', err.message);
    }
  }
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
  const sessionData = {
    step: 'WAIT_EXPENSE_AMOUNT',
    accCode,
    categoryId: cat.id,
    categoryName: cat.category_name,
    sortName: cat.sort_name,
    selectedItem: selectedItem || null,
    requireNote,
    dateKey: getDateKey(),
  };
  setSession(chatId, sessionData);
  await renderWizardAmountPrompt(chatId, messageId, sessionData);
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
        { text: '📅 تغيير التاريخ', callback_data: `ed_date:${exp.id}` },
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

async function showEditDatePicker(chatId, messageId, expId) {
  const exp = await fetchExpenseDetail(expId);
  if (!exp) return;

  const currDate = getDateKey(new Date(exp.spent_at));
  const d0 = shiftCairoDateKey(0);
  const d1 = shiftCairoDateKey(-1);
  const d2 = shiftCairoDateKey(-2);
  const d3 = shiftCairoDateKey(-3);

  await editOrSend(
    chatId,
    messageId,
    [
      `📅 تغيير تاريخ المصروف (#${exp.id} — ${exp.item_name})`,
      `• التاريخ الحالي: ${currDate} (الشهر: ${exp.month_key})`,
      '',
      'اختر التاريخ الصحيح (وسيُحدَّث الشهر المحاسبي تلقائياً):',
    ].join('\n'),
    {
      inline_keyboard: [
        [
          { text: `اليوم (${d0.slice(5)})`, callback_data: `ed_dateset:${exp.id}:0` },
          { text: `أمس (${d1.slice(5)})`, callback_data: `ed_dateset:${exp.id}:-1` },
        ],
        [
          { text: `أول أمس (${d2.slice(5)})`, callback_data: `ed_dateset:${exp.id}:-2` },
          { text: `من 3 أيام (${d3.slice(5)})`, callback_data: `ed_dateset:${exp.id}:-3` },
        ],
        [
          { text: '✍️ كتابة تاريخ محدد يدوياً', callback_data: `ed_dateman:${exp.id}` },
        ],
        [
          { text: '⬅️ رجوع لبطاقة المصروف', callback_data: `ed_open:${exp.id}` },
        ],
      ],
    }
  );
}

async function applyExpenseDateChange(chatId, messageId, expId, newDateKey) {
  const dt = buildCairoTimestampForDateKey(newDateKey);
  const res = await pool.query(
    'UPDATE expenses SET spent_at = $1, month_key = $2 WHERE id = $3 RETURNING id',
    [dt.timestampIso, dt.monthKey, expId]
  );
  if (res.rows.length === 0) {
    await sendMessage(chatId, 'المصروف غير موجود.');
    return;
  }
  await showExpenseEditCard(
    chatId,
    expId,
    messageId,
    `✅ تم تعديل التاريخ إلى ${dt.dateKey} (الشهر المحاسبي: ${dt.monthKey}).`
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

async function saveExpenseTransaction({ chatId, accCode, categoryId, amount, itemName, rawMessage, dateKey = null }) {
  const dt = buildCairoTimestampForDateKey(dateKey);
  const monthKey = dt.monthKey;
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
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [acc.id, cat.id, finalItem, cat.default_expense_type, amount, isLeak, rawMessage, monthKey, dt.timestampIso]
    );
    const expId = insRes.rows[0].id;

    const upd = await client.query(
      'UPDATE accounts SET current_balance = current_balance - $1 WHERE id = $2 RETURNING current_balance',
      [amount, acc.id]
    );
    const newBalance = Number(upd.rows[0].current_balance);

    await client.query('COMMIT');

    const lines = [
      `✅ تم حفظ المصروف (#${expId}): ${formatMoney(amount)} (${dt.dateKey})`,
      `• الصنف: ${finalItem}`,
      `• التصنيف: ${cat.category_name} -> ${cat.sort_name}`,
      `• النوع: ${formatExpenseType(cat.default_expense_type)}`,
      `• الحساب: ${acc.name} (المتبقي: ${formatMoney(newBalance)})`,
    ];
    if (monthKey !== getMonthKey()) {
      lines.push(`• الشهر المحاسبي: ${monthKey}`);
    }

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

async function saveIncomeTransaction({ chatId, accCode, amount, sourceName, dateKey = null }) {
  const dt = buildCairoTimestampForDateKey(dateKey);
  const monthKey = dt.monthKey;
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
      'INSERT INTO income_entries (account_id, source_name, amount, month_key, received_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [acc.id, finalSource, amount, monthKey, dt.timestampIso]
    );
    const incId = insRes.rows[0].id;

    const upd = await client.query(
      'UPDATE accounts SET current_balance = current_balance + $1 WHERE id = $2 RETURNING current_balance',
      [amount, acc.id]
    );

    await client.query('COMMIT');

    const incLines = [
      `✅ تم تسجيل دخل: ${formatMoney(amount)} (${dt.dateKey})`,
      `• المصدر: ${finalSource}`,
      `• الحساب: ${acc.name}`,
      `• الرصيد الجديد: ${formatMoney(upd.rows[0].current_balance)}`,
    ];
    if (monthKey !== getMonthKey()) {
      incLines.push(`• الشهر المحاسبي: ${monthKey}`);
    }

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: incLines.join('\n'),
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

async function saveTransferTransaction({ chatId, fromCode, toCode, amount, reason, dateKey = null }) {
  const dt = buildCairoTimestampForDateKey(dateKey);
  const monthKey = dt.monthKey;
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
      'INSERT INTO transfers (from_account_id, to_account_id, amount, transfer_reason, month_key, transferred_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [fromAcc.id, toAcc.id, amount, finalReason, monthKey, dt.timestampIso]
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

    const trLines = [
      `✅ تم تسجيل التحويل: ${formatMoney(amount)} (${dt.dateKey})`,
      `• من: ${fromAcc.name} (المتبقي: ${formatMoney(updFrom.rows[0].current_balance)})`,
      `• إلى: ${toAcc.name} (الجديد: ${formatMoney(updTo.rows[0].current_balance)})`,
      `• السبب: ${finalReason}`,
    ];
    if (monthKey !== getMonthKey()) {
      trLines.push(`• الشهر المحاسبي: ${monthKey}`);
    }

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: trLines.join('\n'),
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
   التقارير والأرصدة ولوحة التحكم التفاعلية (Mini App)
   ========================================================= */

async function sendDashboardLauncher(chatId, requestedMonthKey = null) {
  const monthKey = requestedMonthKey || getMonthKey();
  const url = buildDashboardUrl(chatId, monthKey);
  if (!url) {
    await sendMessage(
      chatId,
      'لوحة التحليل التفاعلية (Mini App) تعمل عند التشغيل عبر رابط HTTPS على Render.'
    );
    return;
  }

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: [
      `📈 لوحة التحليل التفاعلية — شهر ${monthKey}`,
      '• دائرة مقسّمة تفاعلية (تضغط على أي فئة لتظهر تفاصيلها: كهرباء، غاز، مياه...).',
      '• جدول تحليل تفصيلي بالنسب المئوية وعدد العمليات.',
      '• تبديل سلس بين الشهور، ومقارنة الأساسيات بالكماليات، وتوزيع الأرصدة.',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [{ text: '📊 فتح لوحة التحليل الآن', web_app: { url } }],
      ],
    },
  });
}

async function sendHelp(chatId) {
  const now = getCairoNowParts();
  await sendMessage(
    chatId,
    [
      '🏠 نظام إدارة مصاريف المنزل (النسخة التفصيلية v3.3 + Mini App)',
      `التاريخ: ${now.dateKey} | الشهر المحاسبي: ${now.monthKey} (توقيت القاهرة)`,
      '',
      'الأزرار الرئيسية:',
      '• ➕ تسجيل مصروف: الحساب ← الفئة ← البند التفصيلي ← الصنف ← المبلغ.',
      '• ✏️ تعديل مصروف: تعديل التصنيف أو الاسم أو المبلغ أو الحساب أو التاريخ لأي عملية مسجلة.',
      '• 📅 التسجيل بتاريخ سابق: اختر «أمس / أول أمس / تاريخ آخر» أو اكتب التاريخ مع المبلغ (مثل: 250 أمس فراخ أو 180 11/12).',
      '• 📈 لوحة التحليل: فتح الدائرة التفاعلية وجدول التحليل داخل تليجرام مباشرة.',
      '• 📊 ملخص الشهر: تقرير نصي سريع + تفصيل الفئات + زر اللوحة التفاعلية.',
      '• 💰 تسجيل دخل / 🔄 تحويل بين الحسابات: معالج أزرار كامل مع زر إلغاء.',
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

  const inlineRows = [];
  if (expCount > 0) {
    inlineRows.push([{ text: `🔍 تفصيل فئات شهر ${monthKey}`, callback_data: `sum_cats:${monthKey}` }]);
  }
  const dashUrl = buildDashboardUrl(chatId, monthKey);
  if (dashUrl) {
    inlineRows.push([{ text: '📈 فتح لوحة التحليل (دائرة + جدول)', web_app: { url: dashUrl } }]);
  }

  if (inlineRows.length > 0) {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      reply_markup: { inline_keyboard: inlineRows },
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

    if (data.startsWith('ed_date:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      await showEditDatePicker(chatId, messageId, expId);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('ed_dateset:')) {
      const [, expIdRaw, offsetRaw] = data.split(':');
      const expId = parseEntityId(expIdRaw);
      const offset = parseInt(offsetRaw, 10);
      if (!expId || Number.isNaN(offset)) return;
      await applyExpenseDateChange(chatId, messageId, expId, shiftCairoDateKey(offset));
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'تم تحديث التاريخ' });
      return;
    }

    if (data.startsWith('ed_dateman:')) {
      const expId = parseEntityId(data.split(':')[1]);
      if (!expId) return;
      setSession(chatId, { step: 'WAIT_EDIT_DATE', expId });
      await editOrSend(
        chatId,
        messageId,
        `📅 اكتب التاريخ الصحيح للمصروف (#${expId}) الآن:\nأمثلة: 11/12 أو 2026-12-11 أو أمس أو من 4 أيام`,
        { inline_keyboard: [[{ text: '⬅️ رجوع', callback_data: `ed_date:${expId}` }]] }
      );
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('wiz_date:')) {
      const arg = data.split(':')[1];
      const session = getSession(chatId);
      if (!session) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'انتهت الجلسة، ابدأ من جديد' });
        return;
      }

      if (arg === 'custom') {
        const returnStep = session.step === 'WAIT_WIZ_CUSTOM_DATE' ? session.returnStep : session.step;
        setSession(chatId, { ...session, returnStep, step: 'WAIT_WIZ_CUSTOM_DATE' });
        await editOrSend(
          chatId,
          messageId,
          '📅 اكتب تاريخ العملية الآن:\nأمثلة: 10/12 أو 2026-12-10 أو من 4 أيام أو أمس',
          { inline_keyboard: [[{ text: '⬅️ رجوع للمبلغ', callback_data: 'wiz_date:back' }]] }
        );
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
        return;
      }

      if (arg === 'back') {
        const restored = { ...session, step: session.returnStep || session.step };
        delete restored.returnStep;
        setSession(chatId, restored);
        await renderWizardAmountPrompt(chatId, messageId, restored);
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
        return;
      }

      const offset = parseInt(arg, 10);
      if (!Number.isNaN(offset)) {
        const updated = {
          ...session,
          step: session.step === 'WAIT_WIZ_CUSTOM_DATE' ? session.returnStep : session.step,
          dateKey: shiftCairoDateKey(offset),
        };
        delete updated.returnStep;
        setSession(chatId, updated);
        await renderWizardAmountPrompt(chatId, messageId, updated);
        await tgCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: `التاريخ: ${updated.dateKey}`,
        });
      }
      return;
    }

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

    if (data.startsWith('inc_acc:')) {
      const accCode = data.split(':')[1];
      await showIncomeSourceSelection(chatId, messageId, accCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('inc_src:')) {
      const [, accCode, srcKey] = data.split(':');
      const presetSource = srcKey === 'custom' ? null : INCOME_PRESETS[parseInt(srcKey, 10)] || null;

      const sessionData = {
        step: 'WAIT_INCOME_AMOUNT',
        accCode,
        sourceName: presetSource,
        dateKey: getDateKey(),
      };
      setSession(chatId, sessionData);
      await renderWizardAmountPrompt(chatId, messageId, sessionData);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('tr_from:')) {
      const fromCode = data.split(':')[1];
      await showTransferToSelection(chatId, messageId, fromCode);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

    if (data.startsWith('tr_to:')) {
      const [, fromCode, toCode] = data.split(':');
      const sessionData = {
        step: 'WAIT_TRANSFER_AMOUNT',
        fromCode,
        toCode,
        dateKey: getDateKey(),
      };
      setSession(chatId, sessionData);
      await renderWizardAmountPrompt(chatId, messageId, sessionData);
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }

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

  if (text === '📈 لوحة التحليل' || text.startsWith('/dashboard')) {
    clearSession(chatId);
    const parts = normalizeNumerals(text).split(/\s+/);
    const customMonth = parts[1] && /^\d{4}-\d{2}$/.test(parts[1]) ? parts[1] : null;
    await sendDashboardLauncher(chatId, customMonth);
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

    if (session.step === 'WAIT_EDIT_DATE') {
      const { dateKey, error } = extractDateFromText(text, true);
      if (error || !dateKey) {
        await sendMessage(
          chatId,
          `⚠️ ${error || 'لم أتعرف على التاريخ.'}\nاكتب التاريخ بصيغة مثل: 11/12 أو 2026-12-11 أو أمس أو من 3 أيام.`
        );
        return;
      }
      clearSession(chatId);
      await applyExpenseDateChange(chatId, null, session.expId, dateKey);
      return;
    }

    if (session.step === 'WAIT_WIZ_CUSTOM_DATE') {
      const { dateKey, error } = extractDateFromText(text, true);
      if (error || !dateKey) {
        await sendMessage(
          chatId,
          `⚠️ ${error || 'لم أتعرف على التاريخ.'}\nاكتب التاريخ بصيغة مثل: 10/12 أو 2026-12-10 أو أمس أو من 4 أيام.`
        );
        return;
      }
      const restored = { ...session, step: session.returnStep, dateKey };
      delete restored.returnStep;
      setSession(chatId, restored);
      await renderWizardAmountPrompt(chatId, null, restored);
      return;
    }

    const { amount, note, dateKey: inlineDateKey, dateError } = extractAmountDateAndNote(text);
    if (dateError) {
      await sendMessage(chatId, `⚠️ ${dateError}\nأعد كتابة المبلغ والتاريخ بصيغة صحيحة (مثل: 250 11/12 أو 250 أمس).`);
      return;
    }
    if (!amount || amount <= 0 || amount > 100000000) {
      await sendMessage(chatId, 'من فضلك اكتب مبلغاً صحيحاً أكبر من صفر (مثل: 150 أو ١٥٠)، أو اضغط إلغاء.');
      return;
    }

    const chosenDateKey = inlineDateKey || session.dateKey || getDateKey();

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
        rawMessage: `[Wizard v3.3] ${amount} ${finalItem} (${session.accCode}) [${chosenDateKey}]`,
        dateKey: chosenDateKey,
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
        dateKey: chosenDateKey,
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
        dateKey: chosenDateKey,
      });
      return;
    }
  }

  if (text.startsWith('/')) return;

  const { dateKey: quickDateKey, error: quickDateErr, cleanedText: cleanedQuick } = extractDateFromText(text, false);
  const normalized = cleanedQuick || normalizeNumerals(text);

  if (normalized.startsWith('تحويل')) {
    if (quickDateErr) {
      await sendMessage(chatId, `⚠️ ${quickDateErr}`);
      return;
    }
    const parts = normalized.split(/\s+/);
    const amount = parseFloat(parts[1]);
    if (!amount || amount <= 0) {
      await sendMessage(chatId, 'صيغة التحويل: تحويل <المبلغ> <من: بنك/كاش/محفظة/مدخرات> <إلى: بنك/كاش/محفظة/مدخرات> <السبب> [تاريخ اختياري]');
      return;
    }
    const fromCode = detectAccountCode(parts[2], null);
    const toCode = detectAccountCode(parts[3], null);
    if (!fromCode || !toCode) {
      await sendMessage(chatId, 'حدد حساب المصدر وحساب الوجهة بوضوح (كاش / بنك / محفظة / مدخرات)، أو استخدم زر «🔄 تحويل بين الحسابات».');
      return;
    }
    const reason = parts.slice(4).join(' ');
    await saveTransferTransaction({ chatId, fromCode, toCode, amount, reason, dateKey: quickDateKey });
    return;
  }

  if (normalized.startsWith('دخل')) {
    if (quickDateErr) {
      await sendMessage(chatId, `⚠️ ${quickDateErr}`);
      return;
    }
    const parts = normalized.split(/\s+/);
    const amount = parseFloat(parts[1]);
    if (!amount || amount <= 0) {
      await sendMessage(chatId, 'صيغة الدخل: دخل <المبلغ> <الحساب: بنك/كاش/محفظة> <المصدر> [تاريخ اختياري]');
      return;
    }
    const accCode = detectAccountCode(parts[2], detectAccountCode(normalized, 'cash'));
    const sourceName = parts.slice(3).join(' ') || 'دخل منزل';
    await saveIncomeTransaction({ chatId, accCode, amount, sourceName, dateKey: quickDateKey });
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
   خادم HTTP + Webhook + Mini App Routes (Render Free Web Service)
   ========================================================= */

function startHttpServer() {
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          version: 'v3.3',
          migrated: migrationDone,
          miniApp: WEBHOOK_BASE_URL ? `${WEBHOOK_BASE_URL}/dashboard` : 'local',
          mode: WEBHOOK_BASE_URL ? 'webhook' : 'polling',
          timeCairo: getCairoNowParts().formattedNow,
        })
      );
      return;
    }

    // صفحة لوحة التحليل التفاعلية (Telegram Mini App)
    if (req.method === 'GET' && pathname === '/dashboard') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(DASHBOARD_HTML);
      return;
    }

    // واجهة بيانات التحليل المحمية بتوقيع Telegram أو توكن الجلسة الموقّع
    if (req.method === 'GET' && pathname === '/api/analytics') {
      const initDataHeader = req.headers['x-telegram-init-data'];
      const tokenParam = urlObj.searchParams.get('t');

      const initUserId = verifyTelegramInitData(initDataHeader);
      const tokenChatId = verifyDashboardToken(tokenParam);
      const isAllowed =
        (initUserId && isAuthorized(initUserId)) ||
        (tokenChatId && isAuthorized(tokenChatId));

      if (!isAllowed) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'غير مصرح بالوصول؛ افتح اللوحة من داخل بوت تليجرام.' }));
        return;
      }

      try {
        const requestedMonth = urlObj.searchParams.get('month');
        const payload = await buildMonthlyAnalytics(requestedMonth);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(payload));
      } catch (err) {
        console.error('Analytics API error:', err);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'خطأ في قراءة بيانات التحليل من قاعدة البيانات.' }));
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/webhook') {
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
  console.log('House expenses bot v3.3 running in LOCAL POLLING mode...');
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
      console.log(`House expenses bot v3.3 running in WEBHOOK mode: ${webhookEndpoint}`);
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
