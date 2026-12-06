-- =====================================================================
-- House Expenses Bot — Migration v3 (Granular Categories & Quick Items)
-- الآمن للتشغيل المتكرر (Idempotent) — يحافظ على كل المصروفات المسجلة مسبقاً
-- ملاحظة: ملف index.js ينفذ هذه التحديثات تلقائياً عند التشغيل على Render
-- =====================================================================

BEGIN;

-- 1) إضافة أعمدة التفاصيل السريعة والوصف الإجباري والتفعيل بدون كسر الجدول الحالي
ALTER TABLE categories ADD COLUMN IF NOT EXISTS quick_items TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE categories ADD COLUMN IF NOT EXISTS require_note BOOLEAN DEFAULT FALSE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;

-- 2) تعطيل السورتات المجمّعة القديمة في الفواتير (مع إبقائها في الجدول لحماية المصروفات القديمة)
UPDATE categories
SET is_active = FALSE
WHERE category_name = 'الفواتير والمرافق والاتصالات'
  AND sort_name IN (
    'مرافق أساسية (كهرباء/غاز/مياه)',
    'اتصالات وإنترنت منزلي'
  );

-- 3) إضافة بنود الفواتير والمرافق المفصّلة كبنود مستقلة
INSERT INTO categories (category_name, sort_name, default_expense_type, quick_items, require_note, is_active)
SELECT v.category_name, v.sort_name, v.default_expense_type, v.quick_items, v.require_note, TRUE
FROM (VALUES
  ('الفواتير والمرافق والاتصالات', 'كهرباء', 'fixed_essential', ARRAY['شحن عداد كهرباء', 'فاتورة كهرباء شهرية'], FALSE),
  ('الفواتير والمرافق والاتصالات', 'غاز', 'fixed_essential', ARRAY['فاتورة غاز طبيعي', 'أنبوبة بوتاجاز'], FALSE),
  ('الفواتير والمرافق والاتصالات', 'مياه', 'fixed_essential', ARRAY['فاتورة مياه', 'مياه شرب / قوارير'], FALSE),
  ('الفواتير والمرافق والاتصالات', 'إنترنت منزلي', 'fixed_essential', ARRAY['تجديد الإنترنت المنزلي', 'باقة إنترنت إضافية'], FALSE),
  ('الفواتير والمرافق والاتصالات', 'موبايل واتصالات', 'fixed_essential', ARRAY['شحن / باقة موبايل', 'فاتورة تليفون أرضي'], FALSE),
  ('الفواتير والمرافق والاتصالات', 'خدمات وصيانة عمارة', 'fixed_essential', ARRAY['صيانة عمارة / أسانسير', 'نظافة / بواب'], FALSE)
) AS v(category_name, sort_name, default_expense_type, quick_items, require_note)
WHERE NOT EXISTS (
  SELECT 1 FROM categories c
  WHERE c.category_name = v.category_name AND c.sort_name = v.sort_name
);

-- 4) تحديث الأصناف السريعة والوصف الإجباري لباقي الفئات الموجودة
UPDATE categories SET quick_items = ARRAY['خضار مشكل', 'فاكهة', 'طماطم وبطاطس', 'ورقيات وخضرة'], require_note = FALSE
WHERE sort_name = 'خضار وفاكهة';

UPDATE categories SET quick_items = ARRAY['فراخ / دواجن', 'لحمة بلدي / مفرومة', 'بانيه / شيش', 'سمك / مأكولات بحرية', 'كبدة / سجق'], require_note = FALSE
WHERE sort_name = 'لحوم ودواجن وأسماك';

UPDATE categories SET quick_items = ARRAY['عيش ومخبوزات', 'بيض', 'لبن / حليب', 'جبن ومنتجات ألبان', 'سمنة / زبدة'], require_note = FALSE
WHERE sort_name = 'ألبان وبيض ومخبوزات';

UPDATE categories SET quick_items = ARRAY['أرز / مكرونة', 'زيت طعام', 'سكر / دقيق', 'صلصة وتوابل', 'بقالة ومقاضي شاملة'], require_note = FALSE
WHERE sort_name = 'بقالة وسلع جافة';

UPDATE categories SET quick_items = ARRAY['شاي / قهوة / نسكافيه', 'عصائر / مياه غازية', 'سناكس وحلويات', 'مكسرات / تسالي'], require_note = FALSE
WHERE sort_name = 'مشروبات وسناكس منزلية';

UPDATE categories SET quick_items = ARRAY['وجبات غداء / عشاء', 'فطار جاهز', 'معجنات / بيتزا'], require_note = FALSE
WHERE sort_name = 'أكل جاهز ودليفري للبيت';

UPDATE categories SET quick_items = ARRAY['صابون سائل مواعين', 'سلك وإسفنج', 'مزيل دهون'], require_note = FALSE
WHERE sort_name = 'تنظيف الأطباق والمطبخ';

UPDATE categories SET quick_items = ARRAY['مسحوق غسيل', 'كلور ألوان / أبيض', 'منعم ملابس'], require_note = FALSE
WHERE sort_name = 'غسيل الملابس';

UPDATE categories SET quick_items = ARRAY['منظف أرضيات / ديتول', 'منظف حمام', 'معطر جو'], require_note = FALSE
WHERE sort_name = 'تنظيف الأرضيات والأسطح والحمام';

UPDATE categories SET quick_items = ARRAY['مناديل ورقية', 'أكياس قمامة / ثلاجة', 'فويل / استرتش'], require_note = FALSE
WHERE sort_name = 'ورقيات وأدوات استهلاكية';

UPDATE categories SET quick_items = ARRAY['بنزين 92', 'بنزين 95', 'غاز سيارة'], require_note = FALSE
WHERE sort_name = 'الوقود';

UPDATE categories SET quick_items = ARRAY['تغيير زيت وفلتر', 'غسيل سيارة', 'كاوتش / بطارية', 'صيانة ميكانيكا / كهرباء'], require_note = TRUE
WHERE sort_name = 'الصيانة والدورية';

UPDATE categories SET quick_items = ARRAY['أدوات سباكة', 'مصنعية سباك'], require_note = TRUE
WHERE sort_name = 'سباكة';

UPDATE categories SET quick_items = ARRAY['لمبات إضاءة', 'مفاتيح / فيش', 'مصنعية كهربائي'], require_note = TRUE
WHERE sort_name = 'كهرباء وإضاءة';

UPDATE categories SET quick_items = ARRAY['صيانة ثلاجة / غسالة', 'صيانة تكييف / سخان', 'قطع غيار أجهزة'], require_note = TRUE
WHERE sort_name = 'أجهزة منزلية';

UPDATE categories SET quick_items = ARRAY['أدوية روشتة', 'مسكنات ومستلزمات صيدلية'], require_note = TRUE
WHERE sort_name = 'أدوية وإسعافات';

UPDATE categories SET quick_items = ARRAY['كشف طبيب', 'تحاليل / أشعة'], require_note = TRUE
WHERE sort_name = 'كشوفات وتحاليل منزلية';

UPDATE categories SET quick_items = ARRAY[]::TEXT[], require_note = TRUE
WHERE sort_name = 'متفرقات وطوارئ غير مصنفة';

COMMIT;
