# Personal Processing Platform · منصة المعالجة الشخصية

[Linux server / تجربة سيرفر لينكس](docs/agents/linux-server.md) · [Licenses](THIRD-PARTY-NOTICES.md) · [Security](SECURITY.md)

[English](#english) · [العربية](#arabic) · [Runnable example / مثال عملي](#example) · [Documentation / الوثائق](#documentation)

<a id="english"></a>
## English

A local-first platform for one human **Owner** to process documents and media, search a personal document collection, compare processing results, and keep approved outputs with their provenance. Local processing runs on CPU; cloud processing is an explicit choice subject to disclosure authorization.

An **Artifact** is an accepted input or validated output with a stable identity, content descriptor and provenance. A **Capability** names a processing contract, such as `ExtractDigitalPdf`. A **Provider** is a configured implementation of that contract. An **Operation Run** records one request; a Worker executes its queued work. A **Workflow** connects processing steps. These distinctions let you follow results and retry work without losing its history.

### What you can do

- Inspect PDFs, extract digital PDFs into structured **Document IR** (the engine-neutral document representation) and Markdown, or run **OCR** (optical character recognition) on scanned Arabic/English PDFs to produce Document IR and a searchable PDF. Correct Document IR by deriving new outputs; attempt bounded repair or partial page recovery for rejected PDFs. Approved document paths now emit [Document IR v3](docs/adr/0044-document-ir-v3.md), preserving table spans, explicit relationships and image Artifact references; Markdown/RAG projections are lossy. Historical v1/v2 remain readable.
- Fetch supported media, normalize audio/video to mono 16 kHz PCM16 WAV, and transcribe it locally or through an approved cloud choice. Outputs include the transcript and a separate normalized text view for scoring.
- Add Document IR revisions to a **Collection** (a versioned search scope), then retrieve passages with page/region provenance. Retrieval supplies evidence for a caller; answer generation and verified question answering are outside its scope.
- Publish linear or branched Workflows, compare explicit variants in reproducible **Experiments**, review/select outputs, and propose default changes. Selecting a result does not automatically change a default.

| Channel | Current use |
| --- | --- |
| Local Web | Arabic UI for health, PDF inspection, local OCR, Azure processing/approval, transcription, backups and experiment review. Forms accept existing Artifact IDs; there is no general file-upload or Collection-search screen. |
| Platform Interface | Authenticated HTTP commands and queries for ingestion, processing, Workflows, Collections, experiments and administration. This is the integration boundary. |
| Telegram bot | Owner-only private-chat PDF-to-Markdown Workflow. Send a PDF; use `/ocr` in that attachment's caption for scans. Includes progress, controls, result delivery and signed disclosure decisions. |
| Hermes | Local JSON Lines bridge and **MCP** (Model Context Protocol) stdio tool for an Owner-controlled agent. Operates on existing Artifacts/Workflows within its grant; it currently exposes neither ingestion nor Collection search. The external Hermes agent/gateway is installed separately. |

Telegram is an external service: a PDF sent to the bot passes through Telegram even when platform processing is local. Use local ingestion for private documents that must stay on the machine.

### Requirements and first start

On Oracle Ampere A1 (native Arm64, two cores, 12 GB RAM), follow the [A1 installation and verification steps](docs/agents/ampere-a1.md) for the Arm runtime and Compose override. The commands below use the default amd64 configuration.

The pinned runtime image is held separately. This source includes [behavioral test fixtures](tests/fixtures/review-baselines/README.md) for the local suite.

> **Pinned runtime:** application builds now inherit a pinned local image containing the accepted models and 149 Python packages. Restore `frozen-runtime-9888.tar.zst` with `docker image load --input /path/to/frozen-runtime-9888.tar.zst` before the commands below, then run `npm run docker:check`. The archive is a protected runtime dependency outside Git. Missing it is an explicit infrastructure blocker. The model-download description below applies to the separately retained [provisioning recipe](Dockerfile.runtime), not normal app builds. Cold provisioning currently cannot retrieve the pinned Paddle3.3.0 distribution. See [runtime retention and recovery](docs/agents/docker-retention.md); no new model/default is selected.

Use Linux/WSL with Docker Engine and the Compose plugin; the documented verification environment is Docker Desktop with WSL integration. Install Node.js **22+**, npm and Git on the host. Docker builds the pinned Python/native tools, PDF/media utilities and CPU model runtimes; a host Python installation is not the full runtime.

Plan capacity for more than just the Worker: Compose caps it at **9 GiB RAM, 5 CPUs and a 6 GiB `/tmp` tmpfs**. PostgreSQL, Redis, Qdrant, API-side retrieval models, image builds and backups need additional resources. These are the defaults for the included Compose configuration. Choose capacity and measure model performance for your own workload. See [resource configuration](docs/agents/docker-retention.md#local-resource-policy). Initial builds need Internet access and substantial disk space for dependencies/models and image layers; no verified universal free-disk minimum is documented.

The ordinary application build uses the restored runtime image. The separate [runtime provisioning recipe](Dockerfile.runtime) needs these approved assets:

| Asset | Build preparation |
| --- | --- |
| `model-assets/surya-2/` | Required Surya GGUF weights, backend and licenses matching the [Surya manifest](src/execution/adapters/surya-runtime-manifest.json). The image runs a runtime probe. |
| `model-assets/whisper-large-v3/` | Required five converted model files plus `REVISION`, exactly matching the [Whisper manifest](src/execution/adapters/whisper-runtime-manifest.json). Build verifies file hashes. |
| E5, MiniLM L6, BGE, Paddle and Docling assets | Downloaded during runtime provisioning. Optional local BGE/MiniLM caches can avoid downloads. See [model assets](model-assets/README.md). |

**Confirmed setup gap:** a fresh clone does not include the required Surya/Whisper assets or a complete documented bootstrap for producing both exact bundles. For the ordinary application build, restore the approved amd64 runtime archive. Only a rebuild of that runtime itself needs the separate model bundles.

From the repository root:

```sh
npm ci
# First installation only. Existing installations keep their own credentials.
node ops/init-env.mjs
# Edit .env as described below and confirm the pinned runtime image is available.
npm run docker:check
docker compose config --quiet
docker compose build api
docker compose up --no-build --wait api web worker
docker compose ps
curl --fail http://127.0.0.1:3000/health
curl --fail http://127.0.0.1:8080/health
```

All application services share the image built by `build api`. Starting these three services also starts PostgreSQL, Redis, Qdrant and the one-shot migration service through Compose dependencies. Open [the Web UI](http://127.0.0.1:8080). Adjust the example URLs if you change the ports. API, Web and Qdrant bind published ports to loopback. The Web server uses its configured Client Identity to create an Owner Session for callers inside that boundary. Run the stack on a trusted Owner-controlled machine and keep the published ports on loopback. Public network deployment and multi-user access are outside the supported topology.

`/health` checks the API, PostgreSQL and Redis/migrations. It does **not** prove Worker/model availability, Qdrant search, quality or overall readiness. The UI also queries authenticated `/platform/status` and `/client/capabilities`. Use Provider Catalog metadata and an actual operation to check the processing path.

Inspect startup problems with `docker compose logs --tail=100 migrate api web worker`. To stop development containers while retaining their named volumes, run `docker compose down` **without `--volumes`**. Before upgrading an existing installation, back up and drain affected work; OCR retirement and Document IR v3 migrations deliberately reject affected pending operations/Workflows/Experiments rather than rewrite their history.

### Environment configuration

[`.env.example`](.env.example) is the starting point; [Compose](compose.yaml) is the definitive mapping into each process. `.env` is ignored by Git and is read by Compose; bare `npm run start:api` / `start:web` do not load it automatically.

| Purpose | Variables and action |
| --- | --- |
| Local database and ports | Set `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`; replace the development password. Defaults: `API_PORT=3000`, `WEB_PORT=8080`, `QDRANT_PORT=6333`. Compose supplies internal connection URLs and storage roots. |
| Channel authentication | The initializer generates distinct random secrets for the database, Web, Telegram, Hermes and token signing. The API initializes client identities even when their adapters are offline. Review all five settings on an existing install. Use a unique instance ID/credential per client; see `WEB_CLIENT_IDENTITIES_JSON` for multiple Web instances. |
| Telegram, optional | Set a real `TELEGRAM_BOT_TOKEN`, numeric `TELEGRAM_OWNER_USER_ID`, and `TELEGRAM_LOCAL_API_URL` matching the local API port. Then run `docker compose up --no-build -d telegram`. Do not start it with the example token. |
| Retrieval resources | Defaults: `RETRIEVAL_MODEL_THREADS=4`, `RETRIEVAL_MODEL_BATCH_SIZE=20`, `RETRIEVAL_MODEL_MAX_PROCESSES=2`, `RETRIEVAL_MODEL_QUEUE_LIMIT=16`, `RETRIEVAL_MODEL_IDLE_MS=120000`. Empty `RETRIEVAL_MODEL_TIMEOUT_MS` keeps model deadlines, currently 120 seconds for E5/BGE/MiniLM including queue wait. |
| Azure, optional | Add `AZURE_DI_ENDPOINT`, `AZURE_DI_REGION`, `AZURE_DI_COST_PER_PAGE_USD`, `AZURE_DI_COST_MODEL_REVISION`, `AZURE_DI_KEY_ENVELOPE` and a 64-hex-character `AZURE_DI_OWNER_KEY`. The [key-encryption helper](scripts/encrypt-azure-key.mjs), invoked with `npm run azure:encrypt-key`, reads the Azure API key from stdin and encrypts it using the Owner key from its environment. Never put the plaintext API key in a command argument. |
| Cloud transcription, optional | Set `OPENROUTER_API_KEY` for the five OpenRouter choices or `SONIOX_API_KEY` for Soniox. Compose passes these keys only to the Worker. Missing keys fail explicitly; they do not select another service. |
| Backup/recovery | Stock Compose fixes `BACKUP_STORAGE_ROOT` to `/var/lib/personal-platform/backups`; changing it requires a private Compose override with the matching mount (or an exported value for host execution). `PLATFORM_RECOVERY_KEY` is a 64-hex-character recovery key; the existing Azure Owner key is the fallback. Keep recovery keys separately from backups. |

Do not commit personal settings, credentials, tokens or downloads. Host development requires exporting the actual process inputs (`DATABASE_URL`, `REDIS_URL`, storage paths, client credentials, etc.) yourself; the normal Compose file does not publish PostgreSQL/Redis ports. The supported full-stack recipe above avoids needing a separate host runtime setup.

### Processing choices and accepted limits

Fast/Balanced/Quality are **Capability-specific Profiles**, not one global platform switch. Query `GET /provider-catalog?capability=...` for active revisions rather than copying historical model IDs.

| Retrieval Profile | Current behavior |
| --- | --- |
| **Fast** | `intfloat/multilingual-e5-small` vector retrieval, no rerank. Embeddings are vectors used to find related text. |
| **Balanced — default** | E5 vectors + BM25 keyword search, combined by reciprocal rank fusion (RRF), then `unicamp-dl/mMiniLM-L6-v2-mmarco-v2` with approved v6 ordering. |
| **Quality** | The same hybrid search, then native CPU FP32 `BAAI/bge-reranker-v2-m3`. |

Each search uses at most one reranker on the first 20 candidates. `enableRerank:false` bypasses it. A rerank failure returns upstream ordering with a warning; it does not invoke the other model. Cold loading/hashing is part of latency. No `QualityBGE`/`QualityMiniLM` choices exist.

For OCR, **Local Quality / Surya521 is the default**; **Local Fast / Paddle531** is explicit and needs careful checking of numbers and meaning. Azure Document Intelligence Layout is the approved explicit cloud route. Local OCR produces validated PDF/IR, but structural validity does not guarantee correct reading. Long Arabic pages can time out; handwriting and poor scans have limited reviewed coverage.

Local transcription has **one Quality Profile**: Whisper large-v3 on CPU, `int8_float32`, beam 10, automatic language detection and Silero voice activity detection (VAD). Normalize media first with `MediaNormalize`. Cloud choices are MAI Transcribe 2 (cloud default), Voxtral Small 3.0, Scribe v2, Soniox async v5, GPT Transcribe and Whisper Large v3 (budget choice). Names/IDs are returned by authenticated `GET /transcription-models`; see [transcription](docs/transcription.md). Cloud accepts at most **32 MiB** of normalized WAV; its conservative **USD 2 estimate is not an enforced billing cap**. Unavailable actual costs remain `null`.

External processing waits for an explicit Owner **Disclosure Approval** of the recorded payload, destination and cost plan. Azure can also use a matching, revocable **Easy Mode** grant (scoped advance permission). There is no automatic local-to-cloud fallback. Hermes cannot grant approval itself.

General ingestion is limited to **100 MiB**; URL ingestion also has a 30-second/five-redirect budget and blocks private/loopback destinations. The direct Telegram bot currently enforces **20 MiB input / 50 MiB result delivery**; MCP file delivery is capped at **16 MiB**. Resource admission preserves 25% memory headroom and allows one local heavy CPU job at a time; queued work can be waiting for capacity rather than stuck.

Retrieval hits have `answerSupport.status="Unverified"`. OCR quality varies by input. Historical readiness decisions and measured costs belong to their retained evidence.

### Integrating an agent or client

The [shared example](#example) uses the Web same-origin `/api` proxy and its protected session cookie. Direct clients use `POST /owner/sessions` on port 3000 with `Authorization: ClientCredential <credential>` and `Idempotency-Key`, then `Authorization: Bearer <sessionToken>` for later calls. Sessions expire after 15 minutes; renew with a new session command key under the same identity.

A **Client Identity** authenticates the adapter; an **Authorization Grant** limits its actions/resources. Effective permission is checked on every request, including after grant revocation. Discover it with `GET /client/capabilities`; do not infer authority from a UUID, README or agent instruction. Commands need stable `Idempotency-Key` values for identical retries; changing the payload under the same key returns a conflict. Follow Operation Runs via their read model or resumable server-sent events (SSE); use a fresh read model after `cursor_expired`. A cancellation request is not proof the work has stopped.

Current client behavior also includes:

- [Execution control](docs/contracts/execution-control.md): production Adapters return `PauseUnsupported` for Operation Hold/Resume; Workflow Hold between steps is separate. Progress is not a checkpoint; unavailable duration estimates remain `EstimateUnavailable`.
- [Artifact display and retention](docs/contracts/platform-interface.md#artifact-display-t125): names/tags/notes/classifications do not alter content or provenance. Web supports display editing; pin/unpin uses separately authorized HTTP Owner commands. Automatic retention is **off by default** (`ARTIFACT_RETENTION_ENABLED=0`). Its policy protects originals, unclassified, selected, pinned and referenced outputs. When enabled, eligible reproducible local results can enter deletion after 30 days with a seven-day recovery window. Tags do not pin content.
- [Manual review](docs/contracts/platform-interface.md#manual-review-protocol-129): authorized Owner review fixes a Rubric/sample and records separate acceptance and pairwise judgments in Web. Synthetic `IntegrationFixture` evidence grants no Owner approval, model/default promotion or disclosure permission.
- [Diagnostics](docs/contracts/operation-diagnostics.md): an explicit same-client action with a Web request form, without automatic grant expansion or a Hermes tool. Web's foreign-operation observation permission does not grant diagnostics or mutation access.
- [List continuation](docs/contracts/list-pagination.md): follow each endpoint's named envelope and `nextCursor` until `null`; a response may be only one bounded page.

For search, an authorized HTTP client creates `/collections`, adds an extracted/OCR **Document IR Artifact ID** as `documentRevisionId` through `/collections/{id}/memberships` with `expectedRevision`, and calls `/collections/{id}/search` with `{"query":"...","profile":"Balanced"}`. Membership builds/verifies the index; raw PDF IDs are not document revisions. See the [full contract](docs/contracts/platform-interface.md) for shapes, errors, Workflows, corrections and permissions.

For Hermes MCP, install Hermes separately on the same Linux/WSL Owner host. After the platform starts:

```sh
npm run hermes:install -- --dry-run
npm run hermes:install
hermes mcp test personal_platform
```

The installer registers the local stdio `platform_task` tool, preserves other Hermes settings and creates a private config backup. Use `mcp_personal_platform_platform_task` in Hermes:

```json
{"task":{"kind":"run_operation","capability":"InspectPdf","artifactId":"<accepted-artifact-uuid>"},"task_id":"inspect-pdf-1"}
```

Reuse the returned `ownerRequestId` as `owner_request_id` on follow-ups; retry `task_id` only with an identical command. Use `get_operation`, `get_operation_events` and `download_artifact`. MCP downloads are verified private files under `<Hermes home>/downloads/personal-platform/`. Required grants include operation/workflow actions, reads/events and Artifact/download actions as used; Hermes cannot approve disclosure, expand its grant or change defaults. `create_owner_action_request` records a proposal for human review. See MCP setup and removal; installation never restores a revoked/narrowed grant.

### Verification, storage and troubleshooting

```sh
# While editing, pass the affected local test files:
npm test -- tests/cloud-transcribe-ui.test.ts tests/experiment-review-preview.test.mjs
npm test                         # full local behavioral suite
```

Both commands type-check the project and reuse the previous local compilation. Use `npm run typecheck` for a standalone type check. For changes crossing HTTP, process, database, queue, storage or sandbox boundaries, run `npm run docker:check` before the change and `npm run test:acceptance:docker` afterward. Use `npm run test:quality:docker` for an explicit full digital-PDF or retrieval comparison.

Docker acceptance covers real HTTP/process/database/queue/storage/sandbox boundaries and writes `acceptance-reports/<run-id>/readiness.json` and `.md`. Its successful exit and the readiness verdict are separate: unmeasured quality gates can remain Missing. The runner isolates development volumes, removes its own topology after success, and retains failures for inspection. Never replace an unavailable run with mocks. See Docker verification before acceptance work or cleanup. `npm run build`, `npm run migrate`, `npm run start:api` and `npm run start:web` are real host commands, but require the configured dependencies/runtime described above; `npm run test:acceptance` assumes an already built/running test topology.

PostgreSQL is the durable record; accepted content lives in the content-addressed payload volume. Compose persists `postgres-data`, `payload-data`, `backup-data`, `redis-data` and `qdrant-data`. Redis holds queues and Telegram tracking; Qdrant holds rebuildable vector indexes. Keep model bundles and personal environment configuration separately reproducible.

Create a verified backup from Web or authenticated `POST /backups` with `{}` (or a recovery key). Accept it only with `status=Completed` and `verificationStatus=Passed`. It includes the consistent PostgreSQL snapshot, migrations, live payloads, encrypted stored secrets and checksums; it excludes Redis, Qdrant, quarantine/staging and Worker temporary data. It does not bundle the Docker image, model assets or `.env`. Copy completed backups to a separate protected storage location and keep the recovery key separately.

Restore targets must be **clean and isolated**, with API/Workers stopped until `Completed`. HTTP restore requires `TARGET_DATABASE_URL`, `TARGET_PAYLOAD_STORAGE_ROOT`, `TARGET_REDIS_URL`, `TARGET_QDRANT_URL`; stock Compose does not forward these, so configure a private override. The CLI is `node scripts/restore.mjs --help` after building; it also requires a migrated control database and authorized Web identity. Restore rebuilds projections and quarantines damaged/missing payloads without inventing deletion. See [backup policy](docs/adr/0041-verified-backup-and-recovery-policy.md), [restore policy](docs/adr/0042-verified-restore-and-reconciliation.md) and the [restore contract](docs/contracts/platform-interface.md#restore-destination-configuration-and-verified-repair).

| Symptom | Next step |
| --- | --- |
| Docker preflight fails | Start Docker/Desktop and enable WSL integration. Socket denial inside a restricted coding sandbox must be retried with approved host access; preserve the actual preflight output if infrastructure remains unavailable. |
| Build cannot copy/probe a model, or hash verification fails | Supply the exact required bundles/cache. Do not disable verification or silently substitute a model. |
| Health fails / Web returns 502 | Check `docker compose ps` and `docker compose logs --tail=100 migrate api web worker`; verify database credentials and migration success. |
| 401 / `action_not_authorized` | Renew the session or inspect the current identity/grant through an authorized Owner channel. Reinstallation does not widen permissions. |
| `Queued` / `AwaitingApproval` | Read `statusReason`/`allowedActions`: check Worker assets, CPU/memory/tmpfs capacity, or approve the exact disclosure plan through an authorized Owner channel. |
| Empty digital extraction / OCR errors | Use OCR for image-only PDFs. Review warnings, numbers and meaning; rejected PDFs may use the bounded recovery API. No automatic cloud retry is implied. |
| `no_active_index` / version conflict / rerank warning | Add valid Document IR/rebuild or reconcile the Collection index; reread the current revision before mutation. A warning means the selected reranker was not proven successful. |
| MCP `platform_bridge_failed` | Check platform health, current grant and private download-directory permissions; see the MCP guide. |

<a id="arabic"></a>
## العربية

منصة محلية أولًا لمعالجة مستندات ووسائط يملكها إنسان واحد، هو **Owner (المالك)**، والبحث في مكتبته ومقارنة نتائج المعالجة وحفظ المخرجات المعتمدة ونسبها. تعمل المسارات المحلية على المعالج CPU، وتُختار الخدمات السحابية صراحةً وتخضع لتفويض الإرسال الخارجي.

**Artifact** سجل ثابت لمحتوى مقبول أو ناتج اجتاز التحقق، وله معرّف ووصف محتوى ونسب. **Capability** عقد قدرة مثل استخراج PDF، و**Provider** تنفيذ مهيأ لهذا العقد. **Operation Run** سجل طلب معالجة تنفذه عملية **Worker** من الطابور. **Workflow** يربط خطوات المعالجة. أما **Document IR** فهو التمثيل المنظم والمحايد للمستند الذي تُشتق منه المخرجات النصية.

### القدرات والقنوات

- فحص PDF رقمي واستخراج Document IR وMarkdown، أو **OCR (التعرّف الضوئي على الحروف)** لملفات عربية/إنجليزية ممسوحة لإنتاج تمثيل منظم وPDF قابل للبحث. يمكن اشتقاق تصحيحات جديدة دون تعديل المصدر، ومحاولة إصلاح PDF مرفوض أو إنقاذ صفحات منه ضمن حدود معلنة. تنتج المسارات المعتمدة [Document IR v3](docs/adr/0044-document-ir-v3.md) بامتدادات الخلايا والعلاقات الصريحة ومعرّفات Artifacts الصور؛ إسقاطا Markdown وRAG فقديان، وتبقى v1/v2 قابلة للقراءة.
- جلب الوسائط المدعومة وتوحيد الصوت/الفيديو إلى WAV أحادي القناة، 16 kHz وPCM16، ثم تفريغه محليًا أو سحابيًا. يُحفظ النص والتطبيع المخصص للقياس منفصلين.
- تنظيم مراجعات Document IR في **Collection (نطاق بحث بعضوية ذات مراجعات)** واسترجاع مقاطع مع مراجع الصفحة والمنطقة. توليد الإجابات والتحقق من صحتها خارج نطاق الاسترجاع الحالي.
- تشغيل Workflows خطية أو متفرعة، وإجراء **Experiments (مقارنات مقصودة قابلة لإعادة الإنتاج)** ومراجعة المخرجات واختيارها واقتراح تغيير الافتراضيات. اختيار نتيجة لا يغيّر الافتراضي تلقائيًا.

| القناة | ما تدعمه حاليًا |
| --- | --- |
| الويب المحلي | واجهة عربية للصحة والفحص وOCR وAzure وموافقاته والتفريغ والنسخ الاحتياطي ومراجعة التجارب. النماذج تطلب معرّفات Artifacts موجودة؛ لا توجد شاشة رفع عامة أو بحث Collections. |
| Platform Interface | واجهة HTTP موثقة ومحمية للأوامر والاستعلامات؛ هي نقطة الربط للإدخال والمعالجة والبحث وWorkflows والتجارب والإدارة. |
| بوت Telegram | محادثة خاصة للمالك فقط؛ أرسل PDF لتحويله إلى Markdown، وأضف `/ocr` في وصف المرفق نفسه للممسوح. يدعم المتابعة والتحكم وتسليم النتائج وقرارات إفصاح بأزرار موقعة. |
| Hermes | جسر محلي بصيغة JSON Lines وأداة **MCP (بروتوكول سياق النموذج)** عبر stdio لوكيل يسيطر عليه المالك. يعمل على Artifacts وWorkflows موجودة ضمن تفويضه، ولا يوفّر الإدخال أو بحث Collections حاليًا. تثبيت وكيل Hermes وبوابته منفصل. |

إرسال ملف عبر Telegram يمر بخوادم Telegram حتى لو جرت معالجته محليًا؛ للملفات التي يجب أن تبقى على الجهاز استخدم الإدخال المحلي.

### المتطلبات والإعداد والتشغيل

على Oracle Ampere A1 بنواتين وذاكرة 12 GB اتبع [دليل Arm64](docs/agents/ampere-a1.md) لتحميل صورة التشغيل المناسبة واستخدام إعداد Compose الخاص به. الأوامر أدناه تخص إعداد amd64 الافتراضي.

صورة التشغيل المثبّتة محفوظة خارج اللقطة. يضم المصدر [بيانات اختبار السلوك](tests/fixtures/review-baselines/README.md) للاختبارات المحلية.

> **صورة التشغيل:** بناء التطبيق يرث الآن صورة محلية مثبّتة تضم النماذج المعتمدة و149 حزمة Python. استعد أرشيف `frozen-runtime-9888.tar.zst` المحفوظ خارج Git بواسطة `docker image load --input /path/to/frozen-runtime-9888.tar.zst`، ثم نفّذ `npm run docker:check` قبل أوامر التشغيل أدناه. غياب الصورة مانع بنية تحتية صريح. وصف تنزيل النماذج أدناه يخص [وصفة تجهيز البيئة المنفصلة](Dockerfile.runtime)؛ بناء التطبيق المعتاد لا يعيد تنزيلها. تجهيز البيئة من الصفر متعطل حاليًا عند تنزيل Paddle3.3.0 المثبّت. راجع [سياسة الاحتفاظ والاستعادة](docs/agents/docker-retention.md).

تحتاج Linux/WSL وDocker وCompose، وNode.js **22+** وnpm وGit على المضيف. البيئة الموثقة للتحقق هي Docker Desktop مع تكامل WSL. يبني Docker أدوات Python وPDF والوسائط والنماذج المثبتة؛ تثبيت Python على المضيف وحده لا يجهّز بيئة التشغيل.

حدود Worker في Compose هي **9 GiB ذاكرة و5 CPUs و6 GiB لمساحة `/tmp` المؤقتة في الذاكرة**؛ تحتاج بقية الخدمات ونماذج الاسترجاع داخل API والبناء والنسخ موارد إضافية. هذه حدود Compose الافتراضية. اضبط السعة وقِس أداء النماذج على جهازك ومدخلاتك. راجع [ضبط الموارد](docs/agents/docker-retention.md#local-resource-policy). يحتاج البناء الأول الإنترنت ومساحة للنماذج والصور؛ لا يوجد حد أدنى عام موثق للمساحة الحرة.

يستخدم بناء التطبيق المعتاد صورة التشغيل المستعادة. تحتاج [وصفة تجهيز البيئة](Dockerfile.runtime) إلى `model-assets/surya-2/` وفق [بيان Surya](src/execution/adapters/surya-runtime-manifest.json)، وإلى ملفات Whisper الخمسة المحوّلة مع `REVISION` داخل `model-assets/whisper-large-v3/` وفق [بيانه](src/execution/adapters/whisper-runtime-manifest.json). أصول النموذجين خارج Git، وتجهيز الحزمتين المطابقتين من نسخة جديدة غير موثّق بالكامل. تنزّل وصفة التجهيز أصول E5 وMiniLM وBGE وPaddle وDocling. راجع [أصول النماذج](model-assets/README.md).

من جذر المستودع:

```sh
npm ci
# للتثبيت الجديد فقط. احتفظ بإعدادات التثبيت القائم.
node ops/init-env.mjs
# عدّل الإعدادات وتحقق من توفر صورة التشغيل المثبّتة.
npm run docker:check
docker compose config --quiet
docker compose build api
docker compose up --no-build --wait api web worker
docker compose ps
curl --fail http://127.0.0.1:3000/health
curl --fail http://127.0.0.1:8080/health
```

تستخدم خدمات التطبيق صورة مشتركة، وتبدأ الخدمات التابعة والترحيلات تلقائيًا. افتح [الويب المحلي](http://127.0.0.1:8080)، وعدّل عناوين الأمثلة إن غيّرت المنافذ الافتراضية. ترتبط منافذ API وWeb وQdrant المنشورة بـloopback. يستخدم خادم الويب هوية العميل المهيأة لإنشاء جلسة Owner للطلبات داخل هذه الحدود. شغّل المنصة على جهاز موثوق يديره المالك وأبقِ المنافذ المنشورة على loopback. النشر الشبكي العام والوصول متعدد المستخدمين خارج البيئة المدعومة. يفحص `/health` اتصال API وPostgreSQL وRedis والترحيلات؛ افحص جاهزية Worker والنماذج والبحث بعملية فعلية.

ابدأ من [`.env.example`](.env.example)، وراجع [Compose](compose.yaml) لمعرفة ما يصل إلى كل عملية:

- يولّد أمر التهيئة أسرارًا مستقلة لقاعدة البيانات والويب وTelegram وHermes وتوقيع الرموز. يهيّئ API هويات العملاء حتى لو كانت محوّلاتهم متوقفة. راجع القيم الخمس عند استعمال إعداد قديم. لكل عميل معرّف وأسرار مستقلة، ويتيح `WEB_CLIENT_IDENTITIES_JSON` تعدد مثيلات الويب.
- المنافذ الافتراضية `API_PORT=3000` و`WEB_PORT=8080` و`QDRANT_PORT=6333`. يضبط Compose روابط الخدمات الداخلية ومسارات التخزين. لا يحمّل تشغيل أوامر Node المباشرة `.env` تلقائيًا، ولا ينشر Compose الحالي منافذ PostgreSQL وRedis للمضيف.
- لتفعيل Telegram اضبط رمز البوت ومعرّف المالك الرقمي و`TELEGRAM_LOCAL_API_URL`، ثم شغّل `docker compose up --no-build -d telegram`. لا تستخدم الرمز البديل من المثال.
- للاسترجاع: 4 خيوط، دفعة 20، عمليتان مقيمتان وطابور 16، وإخلاء بعد 120000ms من الخمول، عبر متغيرات `RETRIEVAL_MODEL_*` الموضحة في المثال. ترك المهلة فارغة يبقي مهلة E5/BGE/MiniLM البالغة 120 ثانية، وتشمل انتظار الطابور.
- لـAzure أضف `AZURE_DI_ENDPOINT` و`AZURE_DI_REGION` و`AZURE_DI_COST_PER_PAGE_USD` و`AZURE_DI_COST_MODEL_REVISION` و`AZURE_DI_KEY_ENVELOPE` و`AZURE_DI_OWNER_KEY` بطول 64 خانة hex. يقرأ `npm run azure:encrypt-key` مفتاح الخدمة من stdin ويشفّره بمفتاح المالك من البيئة؛ لا تضع السر الخام في معاملات الأمر.
- للتفريغ السحابي اضبط `OPENROUTER_API_KEY` أو `SONIOX_API_KEY` حسب الخدمة؛ يصلان إلى Worker فقط. غياب المفتاح ينتج فشلًا صريحًا.
- للنسخ: يثبت Compose قيمة `BACKUP_STORAGE_ROOT` إلى `/var/lib/personal-platform/backups`؛ لتغييرها يلزم override خاص مع mount مطابق، أوتصديرها عند تشغيل المضيف. متغير `PLATFORM_RECOVERY_KEY` مفتاح استعادة من 64 خانة hex، مع استخدام مفتاح مالك Azure القائم بديلًا عند غيابه. احتفظ بمفتاح الاستعادة منفصلًا عن النسخ.

لا تودع الإعدادات الشخصية أو الأسرار أو الرموز أو التنزيلات في Git. للتشخيص استخدم `docker compose logs --tail=100 migrate api web worker`. للإيقاف مع حفظ البيانات استخدم `docker compose down` دون `--volumes`. قبل ترقية تثبيت قائم احفظ نسخة وصفِّ العمل المتأثر؛ ترفض ترحيلات تقاعد OCR وجود أعمال معلقة بدل تغيير اختيارها التاريخي.

### الخيارات وحدود الجاهزية

**Profile** حزمة إعدادات لقدرة محددة؛ ليست Fast وBalanced وQuality مفتاحًا عامًا لكل المنصة. استعلم عن المراجعات النشطة عبر `GET /provider-catalog?capability=...`.

| خيار الاسترجاع | التنفيذ المعتمد |
| --- | --- |
| **Fast** | نموذج `intfloat/multilingual-e5-small` للبحث بمتجهات تمثل معنى النص، دون إعادة ترتيب. |
| **Balanced — الافتراضي** | E5 مع بحث الكلمات BM25 ودمج الرتب RRF، ثم `unicamp-dl/mMiniLM-L6-v2-mmarco-v2` وقواعد v6. |
| **Quality** | البحث الهجين نفسه ثم `BAAI/bge-reranker-v2-m3` على CPU بدقة FP32 الأصلية. |

يعمل نموذج إعادة ترتيب واحد على أول 20 مرشحًا. يعطّل `enableRerank:false` المرحلة صراحةً، ويُرجع فشلها ترتيب المرحلة السابقة مع تحذير، دون استبدال النموذج. تحميل النموذج والتحقق من بصماته يدخلان في زمن الطلب البارد. لا توجد خيارات مستقلة باسم QualityBGE أو QualityMiniLM.

OCR الافتراضي **Local Quality / Surya521**، والسريع **Local Fast / Paddle531** باختيار صريح ومراجعة الأرقام والمعنى. Azure Layout هو المسار السحابي المعتمد الصريح. صحة PDF/IR لا تضمن صحة القراءة؛ قد تنتهي مهلة صفحات عربية طويلة، وتغطية الخط اليدوي والمسح الضعيف محدودة.

التفريغ المحلي له خيار Quality واحد: Whisper large-v3، و`int8_float32` وbeam 10 وكشف اللغة تلقائيًا و**VAD (كشف النشاط الصوتي)** من Silero. وحّد المدخل عبر `MediaNormalize` أولًا. الخيارات السحابية الستة: MAI Transcribe 2 الافتراضي، وVoxtral Small 3.0، وScribe v2، وSoniox async v5، وGPT Transcribe، وWhisper Large v3 الاقتصادي. يعرض `GET /transcription-models` الأسماء والمعرّفات للمخول. الحد السحابي **32 MiB** من WAV الموحد؛ تقدير **2 USD ليس سقف فوترة مفروضًا**، والتكلفة الفعلية غير المتاحة تبقى `null`. راجع [التفريغ](docs/transcription.md).

ينتظر الإرسال الخارجي **Disclosure Approval (موافقة إفصاح)** صريحة من المالك على خطة الحمولة والوجهة والتكلفة. يمكن لـAzure استخدام منحة **Easy Mode (سماح مسبق محدود قابل للإلغاء)** مطابقة. لا انتقال تلقائي من المحلي إلى السحابة، ولا يوافق Hermes لنفسه.

حد الإدخال العام **100 MiB**؛ ولجلب URL مهلة 30 ثانية و5 تحويلات مع حجب العناوين الخاصة والمحلية. حد البوت المباشر **20 MiB للمدخل و50 MiB لتسليم الناتج**، وحد تنزيل MCP **16 MiB**. يحفظ قبول العمل هامش ذاكرة 25% ويسمح بوظيفة CPU ثقيلة محلية واحدة؛ قد تنتظر الوظيفة الموارد.

تُرجع نتائج الاسترجاع `answerSupport.status="Unverified"`. تختلف جودة OCR حسب المدخل. تبقى قرارات الجاهزية والتكاليف المقاسة مرتبطة بأدلتها التاريخية.

### الاستخدام والربط والصلاحيات

من الصفحة الرئيسية لمتن اختر «تشغيل المتاح» وارفع ملف PDF لا يتجاوز 20 صفحة. تشغّل المنصة Surya وPaddle محليًا وتعرض مخرجاتهما ومدة التنفيذ. احتفظ بعنوان التجربة لفتحها لاحقًا. يمكنك تنزيل المخرجات وتوثيق اختيارك من شاشة المقارنة. تجد أدوات التشغيل الفردي في قسم «المعالجة». يمكنك رفع PDF مباشرة للفحص أو القراءة، ورفع WAV أو MP3 أو MP4 للتفريغ. يقبل قسم «المعالجة من رابط» روابط PDF المباشرة وروابط الصوت والفيديو العامة عبر MediaFetch. توفر الوسائط من الرابط يعتمد على المصدر وإتاحة الجلب. يحفظ متن آخر اختيار للوضع والخط في المتصفح.

ينفّذ [المثال المشترك أدناه](#example) رفع PDF ومعالجته وتنزيله عبر `/api` في الويب وجلسة محفوظة بكوكي محمية. للربط المباشر مع API: افتح `POST /owner/sessions` على المنفذ 3000 باستخدام `Authorization: ClientCredential <credential>` و`Idempotency-Key`، ثم استخدم `Authorization: Bearer <sessionToken>`. تنتهي الجلسة بعد 15 دقيقة؛ جدّدها بمفتاح أمر جلسة جديد للهوية نفسها.

**Client Identity** هوية العميل التقنية، و**Authorization Grant** تفويض أفعاله وموارده. استعلم عن الصلاحيات عبر `/client/capabilities`؛ يعاد فحصها مع كل طلب وبعد الإلغاء. المعرّفات وتعليمات الوكيل لا تمنح سلطة. أعد مفتاح `Idempotency-Key` نفسه فقط عند تكرار أمر مطابق لمنع تكرار الأثر. تابع Operation Run باستعلام الحالة أو **SSE (أحداث يرسلها الخادم)**، واقرأ الحالة مجددًا عند `cursor_expired`. قبول طلب الإلغاء لا يثبت انتهاء التنفيذ.

يشمل السلوك الحالي أيضًا:

- [التحكم بالتنفيذ](docs/contracts/execution-control.md): تعيد Adapters الإنتاجية `PauseUnsupported` عند Hold/Resume للعملية؛ تعليق Workflow بين الخطوات مستقل. التقدم ليس checkpoint، والتقدير غير المتاح يبقى `EstimateUnavailable`.
- [عرض Artifacts والاحتفاظ](docs/contracts/platform-interface.md#artifact-display-t125): الاسم والوسوم والملاحظات والتصنيفات لا تغير المحتوى أوالنسب. يدعم الويب تحرير العرض، والتثبيت وإلغاؤه بأوامر HTTP مخولة مستقلة للمالك. التنظيف التلقائي **معطل افتراضيًا** (`ARTIFACT_RETENTION_ENABLED=0`)؛ تحمي سياسته الأصول وغير المصنفة والمختارة والمثبتة والمخرجات المشار إليها. عند التفعيل قد تدخل النتائج المحلية المؤهلة القابلة لإعادة الإنتاج الحذف بعد30 يومًا، مع مهلة استعادة7 أيام. الوسوم لا تثبت المحتوى.
- [المراجعة اليدوية](docs/contracts/platform-interface.md#manual-review-protocol-129): تثبت مراجعة المالك المخولة Rubric والعينة، وتسجل القبول والمفاضلة مستقلين في الويب. دليل `IntegrationFixture` اصطناعي ولا يمنح موافقة المالك أوترقية نموذج أوافتراضي أوإفصاح.
- [التشخيص](docs/contracts/operation-diagnostics.md): فعل صريح مستقل للهوية المنشئة نفسها، مع نموذج طلب في الويب ودون توسيع تلقائي للمنح أوأداة Hermes. مراقبة الويب لعملية قناة أخرى لا تمنحه تشخيصها أوتعديلها.
- [متابعة القوائم](docs/contracts/list-pagination.md): استخدم غلاف كل مسار و`nextCursor` حتى `null`؛ قد تكون الاستجابة صفحة محدودة فقط.

للبحث عبر HTTP: أنشئ `/collections`، ثم أضف معرّف Artifact من نوع Document IR بوصفه `documentRevisionId` إلى `/collections/{id}/memberships` مع `expectedRevision`؛ تُبنى الفهارس وتُتحقق. بعدها اطلب `/collections/{id}/search` بالجسم `{"query":"...","profile":"Balanced"}`. معرّف PDF الخام ليس مراجعة مستند. راجع [العقد](docs/contracts/platform-interface.md) للأجسام الكاملة والأخطاء وWorkflows والتصحيحات والتفويض.

لـMCP ثبّت Hermes منفصلًا على مضيف Linux/WSL نفسه، واضبط هويته ثم نفّذ بعد تشغيل المنصة:

```sh
npm run hermes:install -- --dry-run
npm run hermes:install
hermes mcp test personal_platform
```

يسجّل المثبّت أداة `platform_task` المحلية ويحفظ نسخة خاصة من إعداد Hermes. مثال الأداة `mcp_personal_platform_platform_task`:

```json
{"task":{"kind":"run_operation","capability":"InspectPdf","artifactId":"<accepted-artifact-uuid>"},"task_id":"inspect-pdf-1"}
```

مرّر `ownerRequestId` المعاد باسم `owner_request_id` في المتابعة، وأعد `task_id` نفسه فقط لأمر مطابق. استخدم `get_operation` و`get_operation_events` و`download_artifact`؛ تحفظ الملفات المتحقق منها تحت `<Hermes home>/downloads/personal-platform/`. يلزم تفويض أفعال التشغيل/Workflow والقراءة والأحداث وتنزيل Artifacts المستخدمة. لا يستطيع Hermes إقرار الإفصاح أو توسيع منحته أو تغيير الافتراضيات؛ `create_owner_action_request` اقتراح ينتظر قرار الإنسان. دليل MCP يشرح الربط والإزالة، والتثبيت لا يعيد منحة ملغاة أو يوسّعها.

### الاختبارات والتخزين والنسخ وحل المشكلات

```sh
# أثناء التعديل، مرّر ملفات الاختبار المرتبطة به:
npm test -- tests/cloud-transcribe-ui.test.ts tests/experiment-review-preview.test.mjs
npm test                         # جميع الاختبارات المحلية
```

يفحص الأمران أنواع TypeScript ويستفيدان من البناء المحلي السابق. إذا احتجت فحص الأنواع وحده، استخدم `npm run typecheck`. للتغييرات التي تعبر حدود HTTP أو العمليات أو قاعدة البيانات أو الطابور أو التخزين أو العزل، شغّل `npm run docker:check` قبل التعديل و`npm run test:acceptance:docker` بعده. شغّل `npm run test:quality:docker` عند الحاجة إلى المقارنة الكاملة للاستخراج الرقمي أو الاسترجاع.

اختبار Docker هو المسار القانوني للتحقق من الحدود الحقيقية بين HTTP والعمليات وقاعدة البيانات والطابور والتخزين والعزل. يكتب `acceptance-reports/<run-id>/readiness.json` و`.md`؛ نجاح الأمر منفصل عن حكم الجاهزية، والجودة غير المقاسة قد تبقى Missing. يعزل بيانات التطوير، وينظف موارده عند النجاح ويحتفظ بالفشل للفحص. لا يُستبدل تشغيل متعذر بمحاكاة؛ راجع دليل Docker. أوامر `build` و`migrate` و`start:api` و`start:web` موجودة فعلًا في [package.json](package.json) لكن تشغيلها على المضيف يحتاج البيئة والخدمات المذكورة؛ `test:acceptance` وحده يفترض بناءً وخدمات اختبار جاهزة.

PostgreSQL مصدر السجلات الدائمة، والحمولات المقبولة في مخزن معنْون ببصمة المحتوى. يحتفظ Compose بأحجام `postgres-data` و`payload-data` و`backup-data` و`redis-data` و`qdrant-data`. Redis للطوابير وتتبع Telegram، وQdrant لفهارس المتجهات القابلة لإعادة البناء. احتفظ أيضًا بما يلزم لإعادة توفير النماذج والإعدادات الشخصية.

أنشئ النسخة من الويب أو `POST /backups` المصرح به مع `{}` أو مفتاح الاستعادة. لا تعتمدها إلا بحالتي `Completed` و`verificationStatus=Passed`. تشمل PostgreSQL والترحيلات والحمولات الحية والأسرار المخزنة المشفرة والبصمات، وتستبعد Redis وQdrant والحجر والتجهيز ومساحات Worker. لا تشمل صورة Docker أو أوزان النماذج أو `.env`. انسخ النسخة المكتملة إلى تخزين منفصل محمي، واحفظ مفتاحها منفصلًا.

الاستعادة إلى وجهة **نظيفة ومعزولة**، مع إبقاء API وWorkers الهدف متوقفة حتى `Completed`. يحتاج HTTP متغيرات `TARGET_DATABASE_URL` و`TARGET_PAYLOAD_STORAGE_ROOT` و`TARGET_REDIS_URL` و`TARGET_QDRANT_URL`؛ لا يمررها Compose الافتراضي، لذا يلزم override خاص. يعرض `node scripts/restore.mjs --help` متطلبات الأداة بعد البناء، ومنها قاعدة تحكم مهاجرة وهوية Web مخولة. تعيد الاستعادة بناء الإسقاطات وتحجر الحمولة التالفة دون اعتبارها محذوفة. راجع [سياسة النسخ](docs/adr/0041-verified-backup-and-recovery-policy.md) و[الاستعادة](docs/adr/0042-verified-restore-and-reconciliation.md) و[عقدها](docs/contracts/platform-interface.md#restore-destination-configuration-and-verified-repair).

| المشكلة | التصرف |
| --- | --- |
| فشل Docker | شغّل Docker وتكامل WSL. رفض المقبس داخل بيئة وكيل مقيدة يُعاد بصلاحيات مضيف معتمدة؛ احتفظ بمخرجات الفحص إذا بقي عائق البنية. |
| أصل نموذج مفقود أو بصمة مخالفة | وفّر الحزمة المطابقة؛ لا تعطل التحقق أو تستبدل النموذج خفيةً. |
| فشل الصحة أو 502 | افحص `docker compose ps` وسجلات `migrate api web worker` وصحة الإعدادات والترحيلات. |
| 401 أو رفض صلاحية | جدّد الجلسة أو راجع الهوية والمنحة من قناة مالك مخولة؛ إعادة التثبيت لا توسعها. |
| `Queued` أو `AwaitingApproval` | اقرأ `statusReason` و`allowedActions`؛ راجع الأصول والموارد أو خطة الإفصاح المطابقة. |
| استخراج فارغ أو خطأ OCR | استخدم OCR للمستند المصوّر وراجع التحذيرات والأرقام؛ للـPDF المرفوض مسار إصلاح محدود. |
| غياب فهرس أو تعارض مراجعة أو تحذير إعادة ترتيب | أضف Document IR صالحًا أو أعد بناء/مصالحة الفهرس، واقرأ المراجعة الحالية قبل التعديل. التحذير لا يثبت نجاح النموذج. |
| `platform_bridge_failed` في MCP | افحص الصحة والتفويض وصلاحيات مجلد التنزيل الخاص ودليل MCP. |

<a id="example"></a>
## Runnable example / مثال عملي

**Example input / مدخل المثال:** Use a locally generated PDF and a current grant. / استخدم PDF مولّدًا محليًا ومنحة سارية.

**English:** With the local stack running, place a small, unencrypted digital PDF at `document.pdf` in the current directory. Run this with Node 22+ from the repository root. It uses the existing local Web identity, selects the active local digital-PDF revision from the Catalog, uploads and validates the input, extracts Markdown, follows the Operation Run and downloads the verified output to a **new** `document-output.md`. It prints IDs and warnings, never credentials. Adjust `PLATFORM_WEB_URL` if you changed `WEB_PORT`. This script starts new work on each invocation; it is not a persistent retry client.

**العربية:** بعد تشغيل الخدمات، ضع PDF رقميًا صغيرًا غير مشفر باسم `document.pdf` في مجلدك الحالي وشغّل المثال بـNode 22+ من جذر المستودع. يستخدم هوية الويب المحلية ويختار مراجعة الاستخراج الرقمي المحلية النشطة من Catalog لرفع الملف وقبوله واستخراجه ومتابعته وتنزيل Markdown المتحقق منه إلى ملف **جديد** باسم `document-output.md`. يطبع المعرّفات والتحذيرات دون الأسرار. اضبط `PLATFORM_WEB_URL` إن غيّرت المنفذ. كل استدعاء يبدأ عملًا جديدًا؛ ليس عميل إعادة محاولة دائمًا.

```sh
node --input-type=module <<'NODE'
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const base = `${process.env.PLATFORM_WEB_URL ?? 'http://127.0.0.1:8080'}/api`;
const bytes = await readFile('document.pdf');
if (!bytes.length || bytes.length > 100 * 1024 ** 2) throw Error('Input must be 1 byte–100 MiB');
const sha256 = value => createHash('sha256').update(value).digest('hex');
let cookie;
async function request(path, { method = 'GET', json, binary, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { 'Idempotency-Key': randomUUID() } : {}),
      ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json !== undefined ? JSON.stringify(json) : binary,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw Error(`HTTP ${response.status}: ${problem.error?.code ?? 'request_failed'}`);
  }
  return response;
}
const session = await request('/owner/sessions', { method: 'POST' });
cookie = session.headers.getSetCookie()[0]?.split(';')[0];
if (!cookie) throw Error('No local Web session cookie');
const json = async (path, options) => (await request(path, options)).json();
// Select the current local digital-PDF revision, independent of Owner defaults.
const catalog = await json('/provider-catalog?capability=ExtractDigitalPdf');
const local = catalog.providers
  .filter(provider => provider.administrativeState === 'Enabled')
  .flatMap(provider => provider.revisions)
  .find(revision => revision.state === 'Active' && revision.bindings
    .some(binding => binding.adapter.id === 'digital-pdf'));
if (!local) throw Error('No enabled local digital-PDF revision');
const input = await json('/ingestion-sessions', { method: 'POST', json: {
  originalName: 'document.pdf', declaredMediaType: 'application/pdf',
  expectedSizeBytes: bytes.length, expectedSha256: sha256(bytes),
} });
await request(`/ingestion-requests/${input.id}/content`, {
  method: 'PUT', binary: bytes, headers: { 'Content-Type': 'application/pdf' },
});
const accepted = await json(`/ingestion-requests/${input.id}/finalize`, { method: 'POST' });
if (accepted.status !== 'Accepted' || !accepted.artifactId) throw Error('Input not accepted');
let run = await json('/operation-runs', { method: 'POST', json: {
  capability: 'ExtractDigitalPdf', artifactId: accepted.artifactId,
  runOverride: { providerRevisionId: local.id },
} });
console.log({ artifactId: accepted.artifactId, operationRunId: run.id });
const deadline = Date.now() + 5 * 60_000;
while (['Queued', 'Running'].includes(run.status) && Date.now() < deadline) {
  await delay(1000);
  run = await json(`/operation-runs/${run.id}`);
}
if (run.status !== 'Succeeded') throw Error(`Operation ${run.id}: ${run.status}; inspect its read model`);
const outputId = run.outputManifest.outputs.markdown[0];
const artifact = await json(`/artifacts/${outputId}`);
const descriptor = artifact.contentDescriptor;
const grant = await json(`/artifacts/${outputId}/download-grants`, { method: 'POST', json: {
  representation: 'original', maximumBytes: descriptor.sizeBytes,
} });
const download = await request(`/downloads/${grant.id}`, {
  headers: { 'X-Download-Token': grant.token },
});
const output = Buffer.from(await download.arrayBuffer());
if (output.length !== descriptor.sizeBytes || sha256(output) !== descriptor.sha256) throw Error('Output integrity mismatch');
await writeFile('document-output.md', output, { flag: 'wx', mode: 0o600 });
console.log({ saved: 'document-output.md', outputId, warnings: run.warnings ?? [] });
NODE
```

**English:** A valid Result Cache may reuse earlier output Artifacts without another engine invocation. Use `forceExecution:true` on the operation command when a fresh execution is required. The Web forms can use the printed input Artifact ID for inspection or OCR. A five-minute polling timeout stops only this example; it does not cancel queued/running work. Download Grants last one minute, allow one use and require the same Client Identity; obtain a fresh grant for another transfer.

**العربية:** قد تعيد ذاكرة النتائج **Result Cache** استخدام مخرجات سابقة دون تشغيل المحرك؛ أضف `forceExecution:true` إلى أمر التشغيل إن احتجت تنفيذًا جديدًا. استخدم معرّف المدخل المطبوع في نماذج الفحص أو OCR بالويب. انتهاء متابعة المثال بعد خمس دقائق لا يلغي العمل. منحة التنزيل صالحة لدقيقة واستخدام واحد وللهوية نفسها؛ أنشئ منحة جديدة لأي نقل آخر.

<a id="documentation"></a>
## Documentation / الوثائق

- [Domain glossary / مصطلحات المجال](CONTEXT.md)
- [Local architecture / المعمارية المحلية](docs/architecture/local-platform.md)
- [Platform Interface / عقد الاستخدام](docs/contracts/platform-interface.md)
- [Transcription / التفريغ](docs/transcription.md)
- [Runtime restoration / استعادة بيئة التشغيل](docs/agents/docker-retention.md)
- [Uninstall / إزالة التثبيت](docs/agents/uninstall.md)

<a id="snapshot-verification"></a>
## Snapshot verification / التحقق من اللقطة

`npm ci --ignore-scripts --no-audit --no-fund`, `npm run typecheck` and `npm run build` run from this tree with Node.js 22+ and the locked dependencies. `npm test` uses the included MiniLM ordering replays and synthetic current-use records. Install Python 3 for the tests that exercise Python adapters. Canonical Docker acceptance additionally needs the pinned runtime image. See the [runtime guide](docs/agents/docker-retention.md). Performance targets depend on the host, model revision and workload. Record a local baseline for the installation you intend to use.

يمكن تشغيل التثبيت وفحص الأنواع والبناء مع Node.js 22+ وnpm والاعتماديات المثبّتة. يستخدم `npm test` بيانات إعادة ترتيب MiniLM وسجلات الاستخدام الحالي المصطنعة المضمّنة. ثبّت Python 3 لاختبارات المحوّلات المكتوبة به. يتطلب قبول Docker الكنسي كذلك صورة التشغيل المثبّتة. راجع [دليل التشغيل](docs/agents/docker-retention.md). تعتمد أهداف الأداء على الجهاز ومراجعة النموذج والمدخلات. سجّل خط أساس محليًا لبيئة التشغيل التي ستستخدمها.

## License / الترخيص

Project-owned software and documentation are available under the [MIT License](LICENSE). Third-party components and model assets are governed by their respective licenses and notices.

كود المشروع ووثائقه المملوكة له متاحة بموجب [ترخيص MIT](LICENSE). تخضع المكونات الخارجية وأصول النماذج لتراخيصها وإشعاراتها الخاصة.
