# تجربة المنصة على سيرفر Linux

على Oracle Ampere A1 بنواتين وذاكرة 12 GB استخدم [إعداد Arm64](ampere-a1.md) الذي يحدد صورة التشغيل وإعداد Compose وأوامر التحقق. لكل معمارية صورة مستقلة وبصمة خاصة بها.

الخطوات التالية تخص مضيف x86-64. يحتاج Worker في الإعداد الافتراضي إلى 5 CPUs و9 GiB ذاكرة، مع سعة إضافية للنظام وبقية الخدمات والبناء. يحتاج العمل الثقيل إلى 4 CPUs و6 GiB ذاكرة قابلة للتخصيص و4 GiB مساحة مؤقتة. أرشيف استعادة amd64 المضغوط نحو 6 GiB، وتحتاج طبقاته بعد التحميل ومساحة البناء والبيانات إلى مساحة إضافية.

للتجربة على مضيف مناسب، ثبّت Git وNode.js 22+ وnpm وPython 3 وDocker Engine مع Compose يدعم `!reset` وutil-linux لأمر `flock`. نفّذ أوامر القبول من Git checkout بحساب Linux ذي UID 1000، إذ تكتب حاوية الاختبار بأذونات ذلك المستخدم في دليل خاص على المضيف. تحقّق من المعمارية والموارد:

```sh
uname -m
id -u
docker info --format '{{.OSType}} {{.Architecture}} {{.NCPU}} CPUs {{.MemTotal}} bytes'
df -h .
```

انقل أرشيف التشغيل المعتمد وملف بصمته عبر قناة خاصة إلى دليل خارج المستودع. من ذلك الدليل تحقّق من البصمة قبل التحميل. نفّذ الخطوة التالية من جذر النسخة النظيفة.

```sh
sha256sum -c frozen-runtime-9888.sha256 && docker image load --input frozen-runtime-9888.tar.zst
```

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run docker:check
npm run test:acceptance:docker
```

بعد نجاح القبول اتبع [بدء التشغيل](../../README.md#arabic). أبقِ Web وAPI وQdrant على loopback. للوصول للواجهة من جهازك، افتح النفق أدناه بعد استبدال اسم المستخدم واسم المضيف، ثم افتح `http://127.0.0.1:8080` على جهازك. تحتاج قواعد الشبكة إلى SSH من عنوانك فقط.

```sh
ssh -N -L 127.0.0.1:8080:127.0.0.1:8080 user@server
```

## Linux host requirements

Restore the privately supplied pinned amd64 runtime on an x86-64 host with capacity for the Worker and the remaining services. Run the checks above from a clean Git checkout. Keep the Web, API and vector database ports on loopback and connect with SSH port forwarding. For Oracle Ampere A1 with two cores and 12 GB RAM, use the [native Arm64 guide](ampere-a1.md).
