DEV SAIDUL MM HELPER — 10-PHASE SUPABASE + CLOUDINARY + OPENROUTER

PROJECT FILES
- index.html
- style.css
- script.js
- config.js (browser-side public configuration)
- api/generate.js
- api/upload.js
- api/_auth.js (Supabase JWT auth helper for API routes)
- package.json
- .env.example

NEW IMPROVEMENTS
1) ১০-Phase Layout & Shared Controls (সঠিক Format):
   - Cloud Account (উপরে অপরিবর্তিত)।
   - Input (1–10): প্রতিটি Input Phase (১, ২, ৩... ১০)-এ শুধু Picture Storage (পাশাপাশি left-to-right)।
   - নিচে Fixed একবারই ৩টি Shared Control (সব Input ও Output Phase ১–১০ এর জন্য কাজ করে):
     * Document Storage (OpenRouter AI-এর জন্য Shared ডকুমেন্ট)
     * AI Prompt or Direction (OpenRouter AI-এর জন্য Shared নির্দেশনা)
     * ✨ Generate with OpenRouter AI বাটন (প্রতিটি Input Picture Phase-এর জন্য ১টি করে Output Phase তৈরি করে: 1 → 1, 2 → 2...)
   - Output (1–10): প্রতিটি Input Picture Phase-এর সাথে মিলিয়ে আলাদা আলাদা Output (1–10), পাশাপাশি left-to-right।
   - Input ও Output সেকশনের আলাদা Quick-Jump Pill (1–10) এবং ← / → বাটন আছে।

2) Speed Optimization:
   - Shared Document Storage ও Prompt একবারই প্রস্তুত করে সব Active Phase-এ পাঠানো হয় (বারবার download/upload হয় না)।
   - mammoth, xlsx এবং jszip লাইব্রেরি পেজ লোডের সময় আর নামানো হয় না; শুধুমাত্র Generate চাপলে দরকার হলেই lazy-load হয় (~1.6 MB দ্রুত লোড)।
   - Cloudinary ছবিগুলো thumbnail আকারে দেখানো হয় (c_limit,w_420,q_auto,f_auto)।
   - OpenRouter AI-তে Cloudinary ছবির optimized HTTPS URL সরাসরি পাঠানো হয় (ব্রাউজারে ডাউনলোড করে আবার Vercel Blob-এ আপলোড করতে হয় না)।
   - Multiple ফাইল parallel upload (একসাথে ৩টি) এবং Supabase-এ batch insert।
   - একাধিক Phase-এর AI generation একসাথে parallel (সর্বোচ্চ ৩টি) চলে, তাই সময় অনেক কম লাগে।
   - পেজ লোডে Supabase-এ duplicate query বন্ধ করা হয়েছে।

3) Bug Fixes:
   - Document file size দেখানোর bug (`docRecord.size` -> `docRecord.file_size`) ঠিক করা হয়েছে।
   - Cross-origin document download ঠিক করা হয়েছে (blob download + new tab fallback)।
   - Duplicate ফাইল skip, Prompt unnecessary save বন্ধ, Delete button double-click protection।
   - Phase 2–10 ছবির metadata স্বয়ংক্রিয়ভাবে `photo_p2..photo_p10` হিসেবে সেভ হয়; যদি Supabase table-এ CHECK constraint থাকে, নিজে থেকেই fallback করে `file_type: "photo"` + internal prefix ব্যবহার করে (কোনো SQL পরিবর্তন ছাড়াই কাজ করে)।
   - Output ফলাফল browser IndexedDB-তে সেভ থাকে, পেজ রিফ্রেশ করলেও হারাবে না (প্রয়োজনে প্রতি Output Phase-এ Clear বাটন আছে)।

CLOUD STORAGE SETUP (একবারই করতে হবে)
1) config.js খুলুন।
2) SUPABASE_PUBLISHABLE_KEY-এর জায়গায় Supabase Dashboard > Project Settings > API Keys থেকে Publishable key বসান।
3) SUPABASE_URL, CLOUDINARY_CLOUD_NAME এবং CLOUDINARY_UPLOAD_PRESET আগে থেকেই project-এর জন্য বসানো আছে।

VERCEL / OPENROUTER
1) GitHub-এ project upload করে Vercel-এ Import করুন।
2) Vercel Storage-এ Blob Store connect করুন (PDF এবং বড় টেক্সট temporary upload-এর জন্য)।
3) Vercel Environment Variables-এ OPENROUTER_API_KEY যোগ করুন।
4) ঐচ্ছিক: CLOUDINARY_CLOUD_NAME env variable যোগ করলে api/generate.js শুধু ওই cloud name-এর ছবিই গ্রহণ করবে।
5) Deploy / Redeploy করুন।

IMPORTANT SECURITY
- কখনো service_role key, database password, Cloudinary API Secret বা OpenRouter API key config.js-এ রাখবেন না।
- OpenRouter API key শুধু Vercel Environment Variables-এ OPENROUTER_API_KEY নামে রাখবেন।

LOCAL TEST
1) npm install
2) `npx vercel dev`
