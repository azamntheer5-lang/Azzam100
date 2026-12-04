# منصة سحب وتفريغ إيصالات واتساب (جاهزة لـ GitHub وVercel وSupabase)

يتكوّن المشروع من:
1. **`web/index.html`**: الموقع المتجاوب للجوال وسطح المكتب (اليمين: الإيصال الأصلي مع معاينة بالضغط المطوّل للصور وملفات PDF تبقى مفتوحة بعد الإفلات وتُغلق بالضغط خارج المربع — اليسار: التفريغ المنظّم: اسم المرسل، اسم المستلم، المبلغ، التاريخ، الوقت، اسم البنك) مع أيقونات **إجمالي اليوم / الأسبوع / الشهر** والتحديث التلقائي وزر **تصفير**.
2. **`supabase/schema.sql`**: إنشاء الجداول ومجلد التخزين `receipts-media` وتفعيل التحديث الفوري (Realtime).
3. **`collector/`**: سكربت Node.js بوضع **قراءة فقط** لسحب الإيصالات من مجموعة واتساب على رقم ثانوي وتفريغها عبر Gemini API وحفظها في Supabase.
4. **`vercel.json` و`.gitignore`**: جاهزان للرفع المباشر على GitHub والنشر الفوري على Vercel بنقرة واحدة.

## خطوة 1: تجهيز Supabase
1. افتح لوحة **Supabase** ← **SQL Editor** ← **New query**.
2. الصق محتوى `supabase/schema.sql` واضغط **Run**.
3. من **Project Settings** ← **API** انسخ `Project URL` و`anon public` (للموقع) و`service_role` (لمجلد `collector/.env` فقط).

## خطوة 2: الرفع إلى GitHub ثم Vercel
1. في **GitHub** أنشئ مستودعًا جديدًا (**New repository**) وارفع إليه مجلد المشروع (أو عبر الأوامر: `git init` ← `git add .` ← `git commit -m "init"` ← `git push`).
2. افتح **Vercel** ← **Add New...** ← **Project** ← اختر المستودع من GitHub واضغط **Deploy** مباشرة (ملف `vercel.json` مضبوط تلقائيًا لفتح الموقع).
3. افتح رابط موقعك واضغط **ربط Supabase** في الأعلى وأدخل `Project URL` و`anon public`.

## خطوة 3: تشغيل سكربت السحب (`collector/`)
1. داخل مجلد `collector/` نفّذ `npm install`.
2. انسخ `.env.example` إلى `.env` وأدخل `GEMINI_API_KEY` و`SUPABASE_URL` و`SUPABASE_SERVICE_ROLE_KEY`.
3. شغّل `npm start` وامسح رمز **QR** من رقمك الثانوي لطباعة معرف المجموعة (`@g.us`) ثم ضعه في `TARGET_GROUP_JID` وأعد التشغيل.
