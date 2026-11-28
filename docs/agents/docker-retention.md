# Restoring the pinned runtime

The default application Dockerfile pins the amd64 runtime by digest. On native Oracle Arm64, follow the [Ampere A1 profile](ampere-a1.md) for its pinned runtime, capacity settings and Compose commands. The
archive and model assets are held separately. Obtain the approved archive and
its SHA-256 file from the authorized custodian. Compare its SHA-256 locally,
load it with `docker image load --input /path/to/frozen-runtime.tar.zst`, then
run `npm run docker:check` to verify Docker and the image identity.

[The provisioning recipe](../../Dockerfile.runtime) identifies the model
material it expects. Provisioning from source still needs the exact Surya and
converted Whisper bundles and access to the pinned Paddle package. Keep the
model licenses and notices supplied with each approved revision.

The standard topology binds published ports to loopback and assumes an
Owner-controlled host. Use an ignored `.env` with strong, distinct credentials
for your configuration. Keep the runtime archive outside Git.

<a id="local-resource-policy"></a>
## Resource configuration and performance targets

- **Worker resources.** The supplied [Compose file](../../compose.yaml) sets the Worker caps. A local Compose override can set `services.worker.cpus` and `services.worker.mem_limit` for the available host. Validate the resolved configuration with `docker compose -f compose.yaml -f /path/to/compose.resources.yaml config --quiet` before using the same files to start the stack.
- **Admission and timeouts.** The Worker checks CPU, memory, and temporary storage before admitting a Job. A heavy Job requests four CPUs, 6 GiB of allocatable memory, and 4 GiB of temporary storage while the Worker reserves 25% of memory headroom. Eight GiB of Worker capacity leaves 6 GiB after that reserve, before active allocations and current usage. The other services and API-side retrieval need additional host capacity. Document and audio adapters have their own execution timeouts in the [runtime](../../src/execution/timeouts.ts).
- **Retrieval resources.** Set `RETRIEVAL_MODEL_THREADS`, `RETRIEVAL_MODEL_MAX_PROCESSES`, and `RETRIEVAL_MODEL_TIMEOUT_MS` in the local `.env` for the host. The timeout covers time waiting for the model as well as inference. Adjust concurrency first if competing processes exhaust CPU or memory.
- **Performance targets.** Use a small, representative set of synthetic or authorized inputs with fixed model revisions and settings. Record wall time, CPU time, peak RSS and temporary storage. Measure cold and warm runs separately. Set targets for the host and workload you tested, and repeat the same cases after a model, configuration or host change. Historical approvals apply to the source, measurements and environment recorded with them.

## ضبط الموارد وقياس الأداء

- **الموارد:** يحتوي [Compose](../../compose.yaml) على القيم الافتراضية. يمكن استخدام ملف Compose محلي لتعديل `services.worker.cpus` و`services.worker.mem_limit` حسب سعة الجهاز. تحقّق من الإعداد المدمج بـ`docker compose -f compose.yaml -f /path/to/compose.resources.yaml config --quiet` قبل تشغيله بنفس الملفين.
- **قبول العمل:** تحتاج المهمة الثقيلة إلى 4 أنوية و6 GiB ذاكرة قابلة للتخصيص و4 GiB مساحة مؤقتة. يحجز Worker هامش ذاكرة قدره 25%. سعة 8 GiB تترك 6 GiB بعد الهامش وقبل احتساب الاستخدام والمهام القائمة. تحتاج الخدمات الأخرى ونماذج الاسترجاع في API إلى موارد إضافية. لمحوّلات المستندات والصوت مهل تنفيذ في [المصدر](../../src/execution/timeouts.ts).
- **الاسترجاع:** اضبط عدد الخيوط والعمليات المقيمة والمهلة في `.env` عبر `RETRIEVAL_MODEL_THREADS` و`RETRIEVAL_MODEL_MAX_PROCESSES` و`RETRIEVAL_MODEL_TIMEOUT_MS`. تشمل المهلة انتظار النموذج والاستدلال. إذا تنافست العمليات على المعالج أو الذاكرة فابدأ بضبط التوازي.
- **أهداف الأداء:** اختر مدخلات مصطنعة أو مصرحًا بها تمثل استخدامك، وثبّت مراجعات النماذج والإعدادات. قِس الزمن الفعلي وزمن CPU وذروة RSS والتخزين المؤقت، وافصل التشغيل البارد عن الدافئ. حدد الأهداف لهذا الجهاز وهذا الاستخدام، وكرر القياس عند تغيير النموذج أو الإعدادات أو الجهاز. ترتبط الاعتمادات التاريخية بالمصدر والقياسات والبيئة المسجلة معها.
