# Personal Processing Platform

منصة شخصية محلية أولًا يملكها إنسان واحد لمعالجة المستندات والوسائط ومقارنة نتائج المحركات وإدارة المخرجات المعتمدة. هذا الملف هو معجم لغة المجال؛ يعرّف الأسماء القانونية ويمنع الخلط بينها، ولا يصف التنفيذ أو المعمارية.

## Artifacts and documents

**Artifact**:
سجل منطقي ثابت لمحتوى أُدخل إلى المنصة أو اعتمدته عملية ناجحة. هويته مستقلة عن مسار التخزين وبصمة الحمولة، وقد تشترك Artifacts مختلفة في الحمولة نفسها مع اختلاف السياق أو النسب.
_Avoid_: File، Blob، Output عندما يكون المقصود كيان المجال، Failed Artifact

**Artifact Disposition**:
حالة صلاحية استخدام Artifact: `Available` أو `Deletion Requested` أو `Deleted`. طلب الحذف يحجب الاستخدام، وتبقي `Deleted` شاهد الهوية والنسب دون الحمولة. وهي مستقلة عن توفر الحمولة وصحة نسخ التخزين.
_Avoid_: Missing Artifact، Corrupt Artifact عندما يكون المقصود الحذف

**Content Descriptor**:
وصف ثابت للخصائص اللازمة لفهم حمولة Artifact والتحقق منها، مثل نوع الوسائط ومخطط المحتوى وإصداره والحجم والبصمة والترميز. اسم الملف الأصلي ليس Content Descriptor ولا يحدد نوع المحتوى.
_Avoid_: File Metadata، Filename

**Candidate Result**:
ناتج تنفيذ محفوظ مؤقتًا بانتظار التحقق والاعتماد. لا يصبح Artifact ولا يجوز لبقية الوحدات استهلاكه قبل نجاح الاعتماد.
_Avoid_: Temporary Artifact، Partial Artifact

**Ingestion Request**:
سجل طلب إدخال حمولة إلى المنصة عبر رفع أو جلب، ويمكن تتبعه قبل قبول الحمولة. لا ينتج Artifact إلا بعد اجتياز القبول.
_Avoid_: Artifact، Operation Run عندما يكون المقصود طلب الإدخال

**Recovery Attempt**:
سجل ثابت لمحاولة إصلاح حمولة محجورة أو فك تشفيرها، يحفظ الأداة والخيارات والنتيجة والدليل المنقح. لا يعني نجاح الإدخال أو اعتماد Artifact.
_Avoid_: Repair Log، Successful Ingestion

**Raw Evidence**:
استجابة أصلية غير مطبّعة مرتبطة بـOperation Run أو Job Attempt لأغراض النسب والتشخيص. ليست Artifact تلقائيًا.
_Avoid_: Artifact، Candidate Result عندما يكون المقصود الاستجابة الخام

**Artifact Bundle**:
Artifact تمثل مجموعة ثابتة ومرتبة من Artifacts عندما يلزم تمرير المجموعة أو اختيارها كوحدة واحدة. تظل العناصر أعضاء مستقلين بهوياتهم ونسبهم.
_Avoid_: Collection، Folder، Output Manifest عندما يكون المقصود Artifact قابلة للتمرير

**Recovered Page Bundle**:
Artifact Bundle مرتبة لصفحات أمكن إنقاذها من مستند تعذر استرداده كاملًا. لا تمثل PDF كاملًا ولا تخفي الصفحات المفقودة.
_Avoid_: Repaired PDF، Partial PDF

**Partial Recovery Report**:
سجل ثابت يبين الصفحات المستردة والمفقودة وسبب تعذر كل جزء في عملية استرداد جزئي. ليس Artifact بديلة عن المستند الأصلي.
_Avoid_: Output Manifest، Complete Document

**Output Manifest**:
سجل مخرجات Operation Run الذي يربط منافذ الخرج بقوائم مرتبة من Artifact IDs. ليس Artifact ولا مجموعة قابلة للتمرير بذاتها.
_Avoid_: Artifact Bundle عندما يكون المقصود سجل مخرجات التشغيل

**Document IR**:
التمثيل القانوني المنظم والمحايد تجاه المحركات لمحتوى مستند معتمد. هو Artifact ثابت يمكن اشتقاق Markdown ومقاطع الاسترجاع منه دون الرجوع إلى استجابة Provider الخام.
_Avoid_: Provider Response، Markdown، OCR Result

**Document IR Correction**:
تعليمة ثابتة يثبتها الـOwner لتحديث نص أو تأكيد Element Kind أو تعيين Reading Order عند اشتقاق Document IR جديدة، من دون تعديل Artifact المصدر أو هندستها المكانية.
_Avoid_: In-place Edit، Run Override، Provider Setting

**Element**:
وحدة دلالية داخل Document IR، مثل عنوان أو فقرة أو جدول أو صورة. يمكن أن يظهر Element واحد في عدة مواضع أو صفحات.
_Avoid_: Region، Block عندما يكون المقصود المعنى الدلالي

**Region**:
ظهور مكاني لـElement داخل صفحة واحدة. قد تحمل هندسة موثوقة، وتدخل في ترتيب القراءة الصريح للصفحة؛ وهي تصف الموضع لا المعنى الدلالي.
_Avoid_: Element، Bounding Box عندما يكون المقصود الظهور المكاني الكامل

**Page Index**:
الموضع الثابت أحادي البداية للصفحة داخل المستند، والمستخدم للربط والاستشهاد بصرف النظر عن الرقم المطبوع عليها.
_Avoid_: Page Label، Page Number عندما يكون المقصود الموضع داخل المستند

**Page Label**:
العلامة الاختيارية المعروضة للصفحة كما يراها Owner، وقد تختلف عن Page Index ولا تستبدلها في الربط.
_Avoid_: Page Index، Page Identity

**TextRun**:
مقطع نص متصل داخل Element يشترك في مصدر النص والثقة واللغة والاتجاه، ويمكن ربطه بأدق موضع موثوق.
_Avoid_: Paragraph، Word عندما يكون المقصود مقطعًا مختلط المصدر

**Unknown Element**:
Element لم يُحسم نوعه الدلالي بعد، مع بقاء نصه ومواضعه صالحين للاستهلاك والمراجعة.
_Avoid_: Failed Element، Discarded Element

**Type Hint**:
ترشيح غير ملزم لنوع Unknown Element، يسجل مصدره وثقته ولا يغيّر النوع القانوني حتى يؤكده Owner أو Capability متخصصة.
_Avoid_: Element Kind، Confirmed Type

**Extraction Confidence**:
تقدير اختياري مرتبط باستخراج نص أو نوع؛ يكون `Provider-reported` أو `Calibrated` مع مرجع معايرته. الدرجة المبلّغ عنها لا تُقارن بين Providers مباشرة.
_Avoid_: Accuracy، Comparable Score عندما لا توجد معايرة مشتركة

## Execution

**Execution Fingerprint**:
بصمة حتمية لقيم التنفيذ المؤثرة في النتيجة، وتشمل مراجعات العقود والـProvider والـAdapter واعتماديات التشغيل والإعدادات الفعلية والمدخلات المرتبة والتأثيرات المعلنة. لا تشمل أسماء الملفات أو المسارات أو قناة الطلب أو اسم Profile.
_Avoid_: Request Hash، File Hash، Cache Key عندما لا يشمل كامل مؤثرات التنفيذ

**Result Cache**:
فهرس مشتق يربط Execution Fingerprint بمخرجات Operation Run ناجحة وكاملة وقابلة للاستخدام. إعادة الاستخدام تنشئ Operation Run جديدة تشير إلى المصدر وتعيد Artifact IDs نفسها، ولا تخزن نسخة منطقية جديدة من المخرجات.
_Avoid_: Output Copy، Saved Run، caching لنتيجة فاشلة أو جزئية

**Result Source**:
نسب نتيجة Operation Run: إما `Execution` عند التنفيذ الفعلي أو `ResultCache` مع هوية Operation Run المصدر عند إعادة الاستخدام.
_Avoid_: Provider Source، Artifact Provenance عندما يكون المقصود سبب توفر نتيجة التشغيل

**Force Execution**:
طلب صريح يتجاوز Result Cache لتلك Operation Run ويُلزم إنشاء Job وتنفيذها، من دون تغيير إعدادات التنفيذ أو Execution Fingerprint.
_Avoid_: Cache Invalidation، Retry، New Profile

**Capability**:
عقد دلالي مستقل عن المحرك يحدد نوع معالجة ومدخلاتها ومخرجاتها وضماناتها. يمكن لعدة Providers تحقيق Capability واحدة، ويمكن لـProvider واحد تحقيق عدة Capabilities.
_Avoid_: Feature، Engine، Provider

**Capability Binding**:
ارتباط ثابت ضمن Provider Revision يعلن Capability ونطاق عقدها المدعوم وAdapter Revision والقيود المعلنة. الصحة والسعة الحالية ليستا جزءًا منه.
_Avoid_: Capability، Provider Health، Dynamic Capability Discovery

**Provider**:
تسجيل مهيأ وقابل للتشغيل يحقق Capability واحدة أو أكثر عبر Adapter. Provider ليس اسم المورّد أو المكتبة أو الموديل.
_Avoid_: Engine، Model، Service، Vendor

**Provider Revision**:
لقطة ثابتة لإعداد Provider تميز ما استُخدم تاريخيًا دون تغيير هوية Provider. تكون `Active` أو `Retired` القابلة لإعادة التفعيل بعد التحقق أو `Revoked` النهائية.
_Avoid_: Mutable Provider Configuration، Provider عندما يكون المقصود مراجعة بعينها

**Provider Administrative State**:
قرار مستقل يحدد ما إذا كان Provider `Enabled` أو `Disabled` للتشغيلات الجديدة، بصرف النظر عن صحته المرصودة.
_Avoid_: Active Provider، Provider Health

**Provider Health**:
وصف مرصود لقابلية Provider على الخدمة: `Unknown` أو `Healthy` أو `Degraded` أو `Unavailable`، مستقل عن تفعيله الإداري.
_Avoid_: Enabled، Disabled، Active

**Provider Availability**:
وصف تشغيلي مرصود يحدد هل سعة Provider وموارده `Available` أو
`Unavailable` للتشغيلات الجديدة. يتغير مستقلًا عن Provider Revision
وCapability Binding الثابتتين، ولا يستبدل Provider Health أو قرار Admission
الخاص بتخصيص موارد Worker.
_Avoid_: Provider Health، Capability Binding، Admission Decision

**Challenger**:
Provider مسجل للمقارنة أو الاختيار الصريح قبل ترقيته إلى افتراضي؛ ولا تعني صفته دخوله في fallback تلقائي.
_Avoid_: Platform Default، Automatic Fallback

**Adapter**:
كود التكامل الذي يربط عقود المنصة بمحرك أو خدمة، ويمكنه خدمة عدة Providers مسجلة. إعداد Provider وهويته ليسا جزءًا من هوية Adapter.
_Avoid_: Provider، Engine

**Profile**:
حزمة إعدادات افتراضية مسماة وقابلة لإعادة الاستخدام لـCapability محددة. أسماء مثل `Fast` و`Balanced` و`Quality` خاصة بتلك Capability، ولا يلزم وجودها عندما لا تمثل مفاضلة حقيقية. لها مراجعات ثابتة، بينما التعديل الخاص بتشغيل واحد هو Run Override لا Profile جديدة.
_Avoid_: Provider، Model، Global Profile، Global Configuration

**Profile Default**:
تفضيل اختيار تحمله مراجعة Profile لـCapability محددة، ويطبق عند طلب تلك Profile ما لم يوجد Run Override.
_Avoid_: Owner Default، Platform Default

**Owner Default**:
تفضيل اختيار يثبته Owner لـCapability محددة، ويستخدم عند غياب Run Override وProfile Default، ويتقدم على Platform Default.
_Avoid_: User Default، Platform Default

**Platform Default**:
تفضيل الاختيار الأساسي الذي توفره المنصة لـCapability محددة عند غياب تفضيل أعلى.
_Avoid_: Owner Default، Hard-coded Provider

**Run Override**:
تخصيص لإعدادات Operation Run واحدة يعلو الافتراضيات المحسومة دون تغيير Profile أو مراجعتها.
_Avoid_: Temporary Profile، Profile Revision

**Operation Run**:
سجل مجال دائم لطلب تنفيذ Capability واحدة على مدخلات وإعدادات وسياق منشأ محددة. إعادة المحاولات التقنية تخص هذا التشغيل ولا تنشئ Operation Run جديدة.
_Avoid_: Run، Job، Request، Pending Run، Blocked Run، Paused Run

**Job**:
وحدة العمل التشغيلية القابلة للجدولة التي تنفذ Operation Run فعليًا. تبقى Job نفسها عبر الإعادة والتعافي، بينما تسجل كل محاولة على حدة.
_Avoid_: Operation Run، Task، Queue Message

**Job Attempt**:
سجل ثابت لمحاولة واحدة لتنفيذ Job تحت lease واحدة بواسطة Worker Instance، ويحفظ نتيجتها أو واقعة إلغائها أو التخلي عنها وأدلتها التشغيلية. الإعادة التقنية تنشئ Job Attempt جديدة ولا تنشئ Job أو Operation Run جديدة.
_Avoid_: Job، Retry، Operation Run

**Worker Node**:
المضيف المنطقي الذي يوفر بيئة تشغيل لـWorker Instances، وتبقى هويته مستقلة عن دورات تشغيل تلك المثيلات.
_Avoid_: Worker Instance، Worker Process

**Worker Instance**:
مثيل تقني موثق لعملية Worker واحدة منذ تشغيلها حتى خروجها، وله Client Identity مستقلة وينفذ Job Attempts تحت leases محددة.
_Avoid_: Worker Node، Shared Worker Identity، Worker Type

**Runtime Asset**:
حمولة ثابتة لازمة لتهيئة قدرة Worker، مثل أوزان نموذج أو حزمة لغة، وليست Artifact مملوكة للـOwner أو ناتج معالجة.
_Avoid_: Artifact، Model Artifact، Job Input

**Worker Capability Snapshot**:
لقطة ثابتة لإمكانات Worker Instance المعلنة عند تشغيلها، وتثبت توافقها مع Job قبل منح lease.
_Avoid_: Worker Type، Queue Name، Dynamic Capability Discovery

**Execution Environment**:
سياق تشغيل يستضيف Workers ويصف أين يجري التنفيذ، مستقل عن Capability وProvider اللذين يصفان ماذا ينفذ وكيف.
_Avoid_: Provider، Capability، Automatic Fallback

**Control Request**:
سجل نية موثقة للتحكم في Job غير نهائية، مثل الإلغاء أو hold، منفصل عن حالة دورة حياتها الفعلية.
_Avoid_: Paused State، Cancelled عندما يكون المقصود طلب الإلغاء

**Execution Checkpoint**:
حالة استئناف حقيقية يحفظها Execution لنقطة آمنة أعلنها إصدار Adapter صراحة، بمخطط وإصدار وبصمة ونسب وتوافق مع المدخلات والإعدادات والـruntime. لا تصبح Artifact ولا نتيجة جزئية، ولا تنشأ من progress. تبقى خارج مجلد Job Attempt ويعاد فحصها تحت lease جديدة عند الاستئناف.
_Avoid_: Progress Checkpoint، Workflow Checkpoint عندما يكون المقصود حالة داخل Job

**Resource Class**:
تصنيف قانوني لمتطلبات حمل Job لأغراض التوجيه والسعة: `io` أو `light.cpu` أو `standard.cpu` أو `heavy.cpu`.
_Avoid_: Light، Medium، Heavy، Queue Name عندما يكون المقصود Resource Class

**Workflow Definition**:
وصف مُصدّر وقابل لإعادة الاستخدام لخطوات المعالجة واعتمادياتها وعقود مدخلاتها ومخرجاتها، من دون حالة تنفيذ. التعديل بعد النشر ينتج مراجعة جديدة بدل تغيير المراجعة القائمة.
_Avoid_: Workflow، Pipeline عندما يكون المقصود التعريف القانوني

**Workflow Run**:
تنفيذ واحد لمراجعة ثابتة من Workflow Definition على مدخلات وسياق منشأ محددين. الاستئناف يحافظ على هويته، أما إعادة المستخدم بعد النهاية فتنشئ Workflow Run جديدة.
_Avoid_: Workflow، Operation Run، Pipeline، Pending Workflow، Blocked Workflow، Paused Workflow

**Workflow Step Instance**:
الوقوع المنطقي الثابت لخطوة تعريف داخل Workflow Run؛ وينشئ fan-out وقوعًا مستقلًا لكل عضو.
_Avoid_: Operation Run، Job عندما يكون المقصود وقوع الخطوة

**Workflow Step Generation**:
تقييم ثابت لمدخلات وإعدادات وسياسات Workflow Step Instance. إعادة الخطوة يدويًا تنشئ جيلًا جديدًا، بينما retry التقني لا يفعل.
_Avoid_: Job Attempt، Retry، Step Version

**Workflow Output Manifest**:
سجل ثابت يربط منافذ خرج Workflow Definition بـArtifact IDs أو Artifact Bundles عند اكتمال Workflow Run. ليس Artifact ولا Output Manifest لعملية منفردة.
_Avoid_: Output Manifest، Artifact Bundle عندما يكون المقصود سجل خرج Workflow

**Experiment Step**:
خطوة Workflow تفوض المقارنة إلى Experiment محددة وتشير إليها، من دون امتلاك Experiment Trials أو Operation Runs المشاركة.
_Avoid_: Provider Fan-out، Batch عندما يكون المقصود مقارنة

**Result Selection Gate**:
خطوة Workflow تنتظر Result Selection محددة وتتيح Artifact المختارة للخطوات التابعة، ولا تتبع أحدث اختيار ضمنيًا.
_Avoid_: Latest Selection، Manual Approval Step

**Fallback Policy**:
سياسة ثابتة تحدد هل يجوز بعد فشل Operation Run طلب Provider بديل وما حدود ذلك. ليست retry تقنية ولا تتجاوز Security.
_Avoid_: Retry Policy، Implicit Provider Switch

## Experiments and selection

**Catalog Snapshot**:
لقطة ثابتة تجمع إصدارات عقود Capabilities وAdapters ومراجعات Providers وProfiles التي استند إليها اختيار تنفيذ معين.
_Avoid_: Current Catalog، Mutable Catalog

**Selection Decision**:
سجل ثابت يثبت عقد Capability ومراجعات Provider وAdapter وProfile والإعداد الفعلي المختار لـOperation Run، مع أسباب الاختيار والاستبعاد.
_Avoid_: Result Selection، Best Provider عندما يكون المقصود قرار توجيه التنفيذ

**Experiment**:
سياق مقارنة مقصود وثابت يجمع تشغيلات مرشحة تحت مدخلات ومعايير تقييم وسياسة اختيار محددة. إعادة التشغيل الاعتيادية أو محاولات Job ليست Experiment.
_Avoid_: Benchmark Run، Batch، Retry

**Experiment Manifest**:
اللقطة الثابتة القابلة للبصم التي تعرّف Experiment: المدخلات والمرشحين والتقييم والاختيار والموارد والبيئة وإعادة الاستخدام. تغيير أي جزء مؤثر ينتج Experiment مشتقة بدل تعديل الأصل.
_Avoid_: Mutable Experiment Configuration

**Input Case**:
حالة إدخال ثابتة تشير إلى Artifacts وتصف سياق الاختبار والمرجع المتوقع أو Rubric عند وجوده. تستخدمها Experiments وCorpus بوصفها وحدة التغطية والتقييم.
_Avoid_: Test File، Sample عندما يكون المقصود كيان التقييم

**Variant**:
وصفة مرشح كاملة وثابتة داخل Experiment، تشمل Capability أو Workflow والمزود والإعدادات الفعلية. Variant ليست اسم Provider فقط.
_Avoid_: Provider، Model، Option

**Experiment Trial**:
تنفيذ مقصود للزوج Input Case وVariant ضمن تكرار محدد. تشير كل محاولة إلى Operation Run واحدة أو Workflow Run واحدة بحسب Variant. الاستئناف يحفظ هويتي Trial والتشغيل؛ لا تملك Experiments خطوات Workflow أو Jobs. الإعادة التقنية داخل التشغيل تبقى Job Attempt ولا تنشئ Experiment Trial جديدة.
_Avoid_: Job Attempt، Retry، Run

**Evaluation Record**:
سجل ثابت لحكم أو قيمة تقييم مرتبطة بنتيجة وطريقة تقييم وإصدارها ودليلها. إعادة التقييم تنشئ Evaluation Record جديدة ولا تعدل السجل السابق.
_Avoid_: Score عندما يكون المقصود سجل التقييم الكامل

**Selection Recommendation**:
توصية غير ملزمة بمرشح من نتائج Experiment، مع أسبابها أو مقاييسها. لا تصبح Result Selection إلا بسلطة وسياسة تسمحان بالاختيار الملزم.
_Avoid_: Result Selection، Winner

**Result Selection**:
سجل قرار ثابت يختار Artifact من مجموعة مرشحين لغرض محدد، مع الفاعل والسلطة وسبب اختيار مطلوب، ويمكن أن يتضمن مقاييس مؤيدة وملاحظات قرار اختيارية. لا يعدّل Artifact ولا يمنحها حالة فوز عامة.
_Avoid_: Best Result، Winner، Winning Artifact

**Promotion Proposal**:
اقتراح مستقل لترقية نتيجة مقارنة إلى افتراضي لاحقًا. لا تغير Result Selection أو Promotion Proposal أي افتراضي تلقائيًا.
_Avoid_: Automatic Promotion، New Default

**Input Set Revision**:
قائمة ثابتة ومرتبة من Input Cases تخص مقارنة قابلة لإعادة الإنتاج.

**Case Adjudication**:
قرار ثابت بشأن صلاحية Input Case أو استبعادها، يطبق على جميع Variants بالتساوي.

**Baseline**:
دور تسنده Experiment إلى Variant لتكون مرجعًا لقياس التحسن أو regression.
_Avoid_: Winner، Platform Default

**Evaluation Target**:
الـCapability أو مخرج Workflow المحدد الذي تقارنه Experiment.

**Evaluation Contract Revision**:
لقطة ثابتة من Eligibility Gates وMetric Definitions وطرق التقييم.

**Eligibility Gate**:
شرط إلزامي لصلاحية النتيجة، منفصل عن درجات الجودة.
_Avoid_: Metric، Zero Score

**Metric Definition**:
تعريف ثابت لمعنى مقياس ووحدته واتجاه الأفضل وطريقة تجميعه.

**Manual Evaluation Protocol**:
بروتوكول ثابت للتعمية والعشوائية وطريقة عرض النتائج للمقيّم.

**Evaluation Pass**:
مجموعة تقييمات أُجريت على النتائج نفسها تحت عقد وبروتوكول تقييم محددين.
_Avoid_: Experiment، Provider Rerun

**Resource Protocol Revision**:
شروط موارد وبيئة ثابتة تجعل قياسات الأداء قابلة للمقارنة.

**Experiment Budget**:
حدود ثابتة لاستهلاك Experiment تسمح بتفسير اكتمالها أو توقفها الجزئي.

**Reuse Policy**:
قواعد ثابتة تحدد متى يجوز إعادة استخدام نتائج سابقة داخل Experiment.

**Selection Policy Revision**:
قواعد ثابتة للأهلية والقيود وجبهة Pareto وترتيب الأهداف.
_Avoid_: Implicit Overall Score

**Promotion Gate**:
شرط مثبت يجب اجتيازه قبل اقتراح ترقية نتيجة إلى افتراضي.

## Retrieval

**Collection**:
نطاق بحث منطقي ثابت ذو عضوية مُصدّرة، مستقل عن محرك المتجهات والفهارس المادية. تغيّر العضوية ينتج Collection Revision جديدة بدل تغيير التاريخ.
_Avoid_: Artifact Bundle، Folder، Qdrant Collection

**Collection Revision**:
لقطة ثابتة ومتزايدة لعضوية Collection وحالتها المطلوبة عند نقطة زمنية محددة.
_Avoid_: Mutable Collection State

**Collection Membership**:
هوية عضوية ثابتة داخل Collection تربطها بمراجعة مستند فعالة. العضوية هي سياق الإدراج في البحث وليست ملكية للـArtifact.
_Avoid_: Copy، Folder Entry

**Document Revision**:
الدور الذي تؤديه Document IR Artifact ثابتة داخل Collection Membership. لا يوجد مفهوم عام باسم أحدث مراجعة؛ اختيار المراجعة سياقي داخل العضوية.
_Avoid_: Latest Document، Mutable Document، File Version

**Chunking Strategy**:
وصفة ثابتة لتقسيم Document IR وإسقاط بياناتها الوصفية إلى مقاطع قابلة للاسترجاع. أي تغيير يؤثر في الناتج ينشئ مراجعة جديدة.
_Avoid_: Splitter Configuration، Ad-hoc Chunking

**Chunk Set Artifact**:
Artifact واحدة تحمل المقاطع الناتجة من Document Revision وفق مراجعة Chunking Strategy محددة. المقطع يُعنون داخل المجموعة ولا يصبح Artifact مستقلة.
_Avoid_: Chunk Artifact، Collection

**RAG Projection**:
Artifact فقدية قابلة لإعادة البناء من Document IR، تجمع نصًا على مستوى الصفحة مع Page Index وPage Label وRegion IDs تمهيدًا للمعالجة الاسترجاعية. ليست Document IR قانونية ولا Chunk Set Artifact مرتبطة بمراجعة Chunking Strategy.
_Avoid_: Document IR، Retrieval Index، Chunk Set Artifact

**Embedding Space**:
هوية توافق ثابتة للمتجهات تثبت عقدي ترميز document وquery وكل عامل يؤثر في معناها، بما فيه الموديل والمعالجة والأبعاد ومقياس المسافة. تطابق الأبعاد وحده لا يعني توافق فضاءين.
_Avoid_: Embedding Model، Vector Size، Collection

**Embedding Set Artifact**:
Artifact محايدة تجاه قاعدة المتجهات تربط Chunk Set واحدة بـEmbedding Space واحدة. الفهرس المادي إسقاط قابل لإعادة البناء منها وليس مصدر الحقيقة.
_Avoid_: Vector Index، Qdrant Collection

**Lexical Space**:
عقد توافق ثابت للبحث النصي يحدد التحليل والترميز والتطبيع والحقول والأوزان. أي تغيير مؤثر ينشئ Lexical Space جديدة.
_Avoid_: Text Index، Keyword Configuration

**Vector Store Target**:
وجهة مسجلة لحفظ إسقاطات الفهرس المتجهي، بهوية مستقلة عن Collection وProvider.
_Avoid_: Collection، Provider، Qdrant Collection

**Index Generation**:
إسقاط مفهرس قابل للاستبدال لمحتوى Collection تحت مجموعة محددة من عقود التوافق.
_Avoid_: Collection، Vector Store Target

**Active Index Binding**:
المرجع الذي يختار Index Generation الأساسية المستخدمة لمحدد توافق داخل Collection.
_Avoid_: Index Generation، Vector Store Target

**Retrieval Profile**:
وصفة مُصدّرة لبحث محدد تجمع Collection وChunking Strategy وفضاءات التوافق والمسارات والفلاتر والدمج وإعادة الترتيب. لا تثبت اسم محرك التخزين أو جيل فهرس مادي بعينه.
_Avoid_: Search Settings، Qdrant Configuration

**Rerank**:
Capability تعيد ترتيب مجموعة مرشحين للاسترجاع وفق عقد وإصدار محددين.
_Avoid_: Reranker عندما يكون المقصود كيان مجال مستقل

**Retrieval Hit**:
نتيجة استرجاع محايدة تجاه المحرك تشير إلى عضوية المستند والمراجعة والمقطع والنسب ودرجات مراحل البحث. عملية البحث لا تنشئ Artifact من Retrieval Hit.
_Avoid_: Qdrant Hit، Search Artifact

**Retrieval Trace**:
سجل ثابت يفسر تنفيذ استرجاع بعينه، بما يشمل المراجعات والفضاءات والمراحل والمرشحين والدرجات الفعلية.
_Avoid_: Log، Raw Evidence

## Platform interaction

**Command Receipt**:
سجل نتيجة Command يثبت هويتها وحالة قبولها وارتباطها بالمورد الناتج ومفتاح correlation، وتعيد المحاولة المطابقة السجل نفسه.
_Avoid_: Operation Run، Read Model، HTTP Response

**Read Model**:
إسقاط حالي ومُصدّر لمورد منصة، يحمل مراجعة المورد والأفعال المتاحة للعميل ولا يُعاد بناؤه من الأحداث في القناة.
_Avoid_: Client Event، Database Row، Event Snapshot

**Client Event**:
إشعار دلالي مُصدّر ومنقح عن تغير مورد، مرتب داخل ذلك المورد وقابل لإعادة التسليم؛ وهو ليس نسخة كاملة من حالته.
_Avoid_: Read Model، Raw Evidence، Log Event

## Authority and external disclosure

**Owner**:
الإنسان الوحيد صاحب البيانات والسلطة والسياسات في المنصة. Owner ليست حسابًا في نظام متعدد المستخدمين.
_Avoid_: User، Account، Tenant، Admin

**Client Identity**:
مثيل تقني موثق ومفوض ينفذ أفعالًا في المنصة، مثل Web UI أو Telegram Adapter أو وكيل Hermes أو Worker بعينه. قد يمر تفاعل واحد عبر عدة Client Identities مستقلة؛ فالقناة أو فئة العميل ليست Client Identity.
_Avoid_: Channel، User، Client Type

**Owner Session**:
سياق قصير العمر يثبت أن تفاعلًا حاضرًا للـOwner يمر عبر Client Identity موثقة وتحت Authorization Grant سارية. لا يمثل هوية مستقلة للـOwner ولا يجمّد التفويض؛ يعاد التحقق من المنحة والسياسات عند كل فعل.
_Avoid_: User Session، Login Session، Owner Identity، تفويض ثابت

**Authorization Grant**:
تفويض قابل للإلغاء يحدد Capabilities والموارد والقيود المسموح بها لـClient Identity، مع الرفض افتراضيًا. لا يمنح العميل سلطة Owner ولا يسمح له بتوسيع تفويضه.
_Avoid_: Role، Account Permission، Owner Authority

**Download Grant**:
تفويض محدود ومؤقت يتيح لـClient Identity استهلاك تمثيل محدد من Artifact. ليس Authorization Grant عامة ولا ملكية للـArtifact.
_Avoid_: Authorization Grant، Storage URL

**Approval Request**:
سجل انتظار يطلب من Owner قبول Disclosure Plan محددة أو رفضها. لا يمثل موافقة ولا يمنح سلطة قبل حسمه.
_Avoid_: Disclosure Approval، Owner Action Request

**Owner Action Request**:
سجل اقتراح لتغيير أمني أو إداري ينتظر قرار Owner موثقًا. إنشاؤه بواسطة Client Identity لا ينفذ التغيير ولا يمنحها سلطة Owner.
_Avoid_: Disclosure Approval، Authorization Grant

**External Disclosure**:
حدث إرسال حمولة Artifact أو بياناتها الوصفية إلى وجهة خارج الجهاز وفق Disclosure Plan محددة. وقوعه غير قابل للتراجع، وكل محاولة إرسال تمثل سجل تدقيق مستقلًا.
_Avoid_: Upload، Provider Call عندما يكون المقصود الإفصاح الخاضع للسياسة

**Disclosure Approval**:
سجل ثابت لسلطة Owner الصريحة على Disclosure Plan محددة في Strict Mode. لا يستنتجه Agent أو Client Identity، وأي تغيير جوهري في الخطة يتطلب موافقة جديدة.
_Avoid_: Generic Consent، Agent Approval، Implicit Approval، Disclosure Approval Gate

**Disclosure Plan**:
وصف ثابت لإفصاح خارجي مقصود يثبت الغرض وOperation Run وProvider Revision والوجهة ووصف الحمولة والبيانات الوصفية. تنطبق Disclosure Approval أو منحة Easy Mode على هذه الخطة وحدها، وأي تغيير جوهري ينشئ خطة جديدة.
_Avoid_: Generic Consent، Provider Permission

**Strict Mode**:
سياسة الإفصاح الافتراضية التي تتطلب Disclosure Approval صريحة من Owner لخطة محددة قبل الإرسال الخارجي. تسمح الموافقة بإعادات تقنية مطابقة للخطة نفسها، ولا يستطيع Agent أو Client Identity منحها.
_Avoid_: Manual Mode، Ask Every Time

**Easy Mode**:
سماح مسبق قابل للإلغاء ومقيد بـProvider Revision وCapability وفئة بيانات ووجهة أو منطقة محددة. قد يكون محددًا بتاريخ انتهاء أو بلا تاريخ انتهاء، ويظل قابلًا للإلغاء؛ وما يخرج عن نطاقه يعود إلى Strict Mode.
_Avoid_: Unrestricted Mode، Global External Access

## Quality corpus

**Corpus**:
مجموعة مُصدّرة من Input Cases تغطي مخاطر وجودة المنصة وتوفر أساسًا ثابتًا للقبول والمقارنة. تعديل الحالات أو المراجع ينتج مراجعة جديدة بدل إعادة كتابة نتائج سابقة.
_Avoid_: Test Folder، Sample Files

**Golden Reference**:
مرجع ثابت ومُصدّر يحدد الناتج المتوقع أو أساس قياسه لـInput Case. قد يكون دقيقًا أو بنيويًا أو نصيًا أو هندسيًا بحسب Evaluation Contract.
_Avoid_: Provider Snapshot، Raw Evidence

**Holdout Case**:
Input Case محجوزة من الضبط والتشخيص، وتستخدم للتحقق المستقل من الجودة. إذا استُخدمت لتوجيه قرار فلا تبقى Holdout.
_Avoid_: Tuning Case، Regression Fixture

**Corpus Revision**:
مراجعة مُصدّرة وموثّقة ببصمة من Corpus، تحمل الحالات ومراجعاتها وتراخيصها وحساسيتها ومراجعها الذهبية. تعديل الحالة ينتج مراجعة Corpus جديدة بدل تعديل مراجعة قائمة. لكل مراجعة Corpus Capability واحدة، لأن Experiment يقارن هدف تقييم واحدًا.
_Avoid_: Corpus، Test Snapshot

**Corpus Case Materialization**:
ارتباط متحقق بين حالة Corpus معلنة ومستند مستوعَب فعليًا، يسجل معرّف Artifact وبصمة Content Descriptor التي تقرأها المنصة من Artifact نفسه. التوزيع يفرق بين Corpus Case وهي التعلينة المقاسة Corpus Case Materialization وهي الربط المتحقق.
_Avoid_: Corpus Case، Artifact Reference

**Retrieval Corpus Revision**:
مراجعة استرجاع مستقلة موثّقة ببصمة، تثبت أسئلة البحث وأحكام الصلة والإجابات المقبولة وCollection Revision. لا تتبع Experiment Capability؛ بعد استيعاب وثائقها، تنشأ مراجعة مادية جديدة تثبت معرّفات Artifacts وMemberships وChunks التي أصدرتها المنصة وتتحقق من بصمات المحتوى. لا تُعدّل المراجعة المصدّرة.
_Avoid_: Corpus Revision عند الحديث عن الاسترجاع

**Corpus Report**:
قياس مسجَّل لمراجعة Corpus مثبَّتة من Experiment مكتمل، ينشر محاور الجودة حسب الشرائح مع حكم نهائي وأسباب ومراجع أدلة، ودون score كلية. لا ينتج Corpus Report قياسًا ولا عتبة.
_Avoid_: Experiment Report، Benchmark Score

**Case Adjudication**:
قرار Owner موثّق بشأن شاذ في Corpus Report، بسبب إلزامي. التصحيح أو الإزالة أو الإعادة تسمّي مراجعة Corpus مختلفة، فلا تُعاد كتابة المراجعة التي شوهد فيها الشاذ.
_Avoid_: Corpus Report Revision، Anomaly Deletion

**Threshold Calibration**:
قدرة Owner على اشتقاق عتبات رقمية من Corpus Report منشور ذي مراجعة مثبّتة، بعد تشغيل Platform Defaults مؤهلة مرتين على الأقل عليه. لا تُشتق عتبة من تقرير حكمته NeedsHumanReview ولا من Holdout Case.
_Avoid_: Promotion Proposal، Experiment Selection

**Core Corpus**:
الجزء الصغير الثابت والقابل لإعادة التوزيع أو التوليد من Corpus، ويغطي السلوك والجودة الأساسية بصورة قابلة للتكرار.
_Avoid_: Owner Data، Full Benchmark

**Owner Challenge Corpus**:
جزء واقعي وخاص ومحلي من Corpus يمثل بيانات Owner الصعبة ولا يلزم أن يكون قابلًا لإعادة التوزيع.
_Avoid_: Core Corpus، Public Test Data

**Security Corpus**:
جزء معزول من Corpus مخصص للحمولات العدائية وحدود الأمن والاسترداد، ولا يعامل كبيانات اختبار اعتيادية.
_Avoid_: Core Corpus، Owner Challenge Corpus

**Strict Transcript**:
النص المرجعي الذي يحفظ الكلمات واللغات والأرقام كما نُطقت وكُتبت، قبل تطبيع القياس.
_Avoid_: Normalized Scoring View، Provider Transcript

**Normalized Scoring View**:
تمثيل مشتق من Strict Transcript وفق قواعد تطبيع مُصدّرة لأغراض القياس، من دون طمس اختلاف لغوي حقيقي.
_Avoid_: Strict Transcript، Rewritten Transcript

## Backup and recovery

**Verified Backup**:
نسخة احتياطية متسقة ومتحقق من سلامتها بعد الإنشاء، تشمل الحقيقة العلائقية من PostgreSQL، ومخزن الأسرار المشفر، والحمولات الحية المثبتة، مع Manifest موثّق بإصدارات schema والتطبيق وبصمات الملفات والحمولات، وتستبعد تماماً الأنظمة المؤقتة القابلة لإعادة البناء (مثل Redis وQdrant وstaging وWorkers).
_Avoid_: File Archive، Database Dump، Unverified Snapshot

**Backup Record**:
سجل دائم ومفهرس لعملية النسخ الاحتياطي في Control Plane، يحفظ المعرف الفريد، والحالة (Pending، InProgress، Completed، Failed)، وتوقيت الإنشاء والانتهاء، والمسار، والعدد، والحجم الكلي، ونتيجة التحقق المفصلة، وأية أخطاء منقحة بأمان.
_Avoid_: Backup File، Command Receipt

**Payload Pin**:
تثبيت إيجاري مؤقت (lease) لحمولة كائن حي أثناء عملية النسخ الاحتياطي، يمنع الحذف المادي للحمولة أثناء سباق عمليات تفريغ الذاكرة والتنظيف الدوري (GC)، دون تعطيل الحجب أو الحذف المنطقي، وتتجدد مهلته أثناء النسخ والتحقق. يُحذف عند الاكتمال أو الفشل، وتنتهي حمايته عند انتهاء المهلة بعد انقطاع العملية.
_Avoid_: Artifact Lock، Deletion Hold


**Worker Control**:
واجهة داخلية موثقة لتسجيل Worker Instance وطلب leases وملاحظة التحكم، تمنح ExecutionContext محدودة بكل Job Attempt دون كشف قاعدة البيانات أو مفاتيح التخزين. ليست Platform Interface عامة ولا تمنح صلاحيات Owner.
_Avoid_: Worker Repository، Worker API عامة، Owner Session للـWorker

**ExecutionContext**:
سياق مفوض ومحدود بهوية Worker Instance وJob Attempt وlease واحدة، يجهز المدخلات وينشر Candidate Results بمراجع Artifact معتمة وحدود الموارد. تصبح المراجع غير صالحة خارج السياق أو بعد سحب التفويض أو انتهاء lease.
_Avoid_: Storage Handle، Database Session، Artifact ID عندما يكون المقصود مرجعًا محدودًا بالمحاولة

**Artifact Display**:
سجل عرض جانبي متغير مملوك لـArtifacts، يضم اسم العرض والوسوم والملاحظات والتصنيفات كنص عادي. يرتبط بهوية Artifact ولا يغيّر Content Descriptor أو Execution Fingerprint أو Provenance. تعديله مفوض ومراعي لإصدار Artifact؛ يمكن قراءته بعد الحذف دون استهلاك الحمولة.
_Avoid_: Content Descriptor، Original Filename، Provenance عندما يكون المقصود بيانات العرض

**Artifact Retention**:
سياسة منصة مُصدّرة تحفظ تصنيف Artifact وبداية عمرها وتثبيت Owner وأصل طلب حذفها. تبقى Original وUnclassified والمختارة والمثبتة دون أجل؛ تبدأ النتائج المحلية المؤهلة القابلة لإعادة الإنتاج دورة طلب الحذف بعد30 يومًا مع مهلة استرداد7 أيام. التثبيت مستقل عن وسوم Artifact Display وعن Payload Pin الإيجاري للنسخ الاحتياطي. راجع عقد #126.
_Avoid_: Display Tag، Backup Payload Pin عندما يكون المقصود تثبيت Owner الدائم

**Element Relation**:
علاقة قانونية ذات هوية داخل Document IR v3 بين هويتي Element ثابتتين؛ أنواعها `CaptionOf` و`FootnoteOf` و`Continues`. لا تستنتج العلاقة من قرب المواضع. الصور تشير إلى Artifact ID وContent Descriptor ونسب الصفحة/Region؛ بصمة المحتوى لا تستبدل الهوية. راجع [ADR0044](docs/adr/0044-document-ir-v3.md).
_Avoid_: Provider Link، Spatial Proximity عندما يكون المقصود علاقة دلالية مؤكدة

**Manual Review**:
مراجعة ثابتة مرتبطة بـExperiment وRubric ذات مراجعة وبصمة ومراسي وعينة وترتيب عرض محفوظ. تفصل تفضيل نتيجتين عن قبول نتيجة منفردة، وتحفظ أحكام Owner ومراجعاتها وقيمها المفقودة واتساق عناصر مكررة. `IntegrationFixture` دليل عقد اصطناعي مستقل عن أحكام Owner واعتماد جودة النماذج. لا تنشئ Result Selection أوPromotion أوDefault أوDisclosureApproval تلقائيًا.
_Avoid_: Model Approval، Automated Metric عندما يكون المقصود حكم Owner اليدوي

**Operation Diagnostics**:
تمثيل منقح ومُصدّر يُطلب صراحة لتفسير حالة Operation Run ومرحلتها وسبب الانتظار وتصنيف آخر خطأ وآخر محاولة وأمان الإعادة المسجل. يفوض بصلاحية مستقلة ولـClient Identity المنشئة وحدها؛ لا يكشف Raw Evidence ولا يغير العملية أو دليل نجاحها. راجع [العقد](docs/contracts/operation-diagnostics.md).
_Avoid_: Raw Logs، Job Resource، Retry Command عندما يكون المقصود التشخيص المنقح
