# Oracle Ampere A1

Use this profile on a native Linux Arm64 Docker daemon on the two-OCPU,
12 GB A1 host. The profile selects the Arm image pinned in
[`compose.ampere-a1.yaml`](../../compose.ampere-a1.yaml). Keep that image in the
local Docker image store. The amd64 pin is in [`Dockerfile`](../../Dockerfile).
See [OCI Always Free allowances](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
for the tenancy-wide compute and storage totals.

The Worker has a 1.5 CPU quota, 8.5 GiB limit, and the usual 6 GiB temporary
filesystem. Under the A1 CPU profile, the Worker reserves up to 1.25 cores per
Job Attempt. The 25% Worker memory headroom, 6 GiB and 4 GiB memory and temporary
storage requirements for heavy jobs, and one-heavy-attempt rule all apply.
The API runs one local retrieval-model process with one inference thread.
The sandbox still permits only Unix-domain sockets for Surya and denies all
socket creation for the other local inference adapters. PaddleOCR and the
PP-StructureV3 predictors use one SDK inference thread on Arm64. The default
thread count caused a native PaddlePaddle 3.3.0 crash during synthetic OCR.

## Verify Arabic in a searchable OCR PDF

Paddle and Surya preserve logical Unicode in Document IR. The PDF overlay paints
a whole visual line together so selection keeps the spaces between scripts.
The platform's digital extractor checks the logical string against the actual
glyphs before reusing it. Older and ordinary PDFs keep their existing read path.

For a desktop smoke test, open each engine's generated PDF in Firefox's built-in
viewer. Copy the first two Arabic lines and search for each exact phrase in
logical order. Also check a missing phrase and compare Select All with the
expected page text. Firefox supports whole mixed-script queries in the tested
fixture, including `رقم PDF 2026 جديد`. Atril 1.26.2 finds the Arabic phrases
and individual Latin or numeric terms. Its search can miss full phrases that
cross script boundaries. In the mixed example above, Atril may copy the Latin word and number in the opposite order. Use Firefox for whole mixed-script phrases.

The former overlay can still be inspected with pdfplumber and
`extract_text(use_text_flow=True)`. Regenerate an older searchable PDF from
its source scan to use the updated viewer text layer.

## Start from the pinned image

Install Node.js 22+, Docker Engine with Compose and Buildx, a C compiler for
local sandbox tests, and the `acl` package if the account’s UID differs from the
container UID 1000. The Docker daemon must be accessible to your account.
Keep the checkout inside a private parent directory (mode 0700). Clone with
umask 022 so copied source assets are readable by the container user.
For a fresh Docker store, restore the private runtime archive from its directory
before the preflight, using the checksum saved when it was exported:

```sh
sha256sum -c frozen-runtime-arm64.sha256
docker image load --input frozen-runtime-arm64.tar.zst
docker image inspect personal-platform:runtime-arm64@sha256:45ec7db574fc10bce0776e5f72e54997a92f38f98f896a213b4384b78e8a005b --format '{{.Os}}/{{.Architecture}} {{.Id}}'
```

From the root of a fresh checkout, run the acceptance topology before starting
the persistent services on this two-core host. Initialize private credentials
for the new deployment. For an existing installation retain its own `.env`.

```sh
npm ci
npm run typecheck
npm test
export PLATFORM_PROFILE=ampere-a1
npm run docker:check
npm run test:acceptance:docker
node ops/init-env.mjs
docker compose -f compose.yaml -f compose.ampere-a1.yaml build api
docker compose -f compose.yaml -f compose.ampere-a1.yaml up --no-build --wait api web worker
```

Use private deployment credentials with the settings in the
[README](../../README.md#environment-configuration). The canonical acceptance
command uses its own fixture credentials and topology. Access the Web app over
SSH port forwarding. From the client, replace `user@server` with your SSH destination and run
`ssh -N -L 127.0.0.1:8080:127.0.0.1:8080 user@server` and open
`http://127.0.0.1:8080`. Published service ports bind to host loopback.

## Provision an Arm runtime candidate

Use an otherwise empty private directory containing only the model trees `paddle-models/`,
`docling-models/`, `whisper-models/`, `e5-models/`, `bge-models/`,
`minilm-models/` and `surya-runtime/`. The approved frozen runtime supplies
these architecture-independent files. Copy its `/opt` model trees while
excluding `surya-runtime/backend/` and `surya-runtime/manifest.json`. Keep the
Surya model licenses, GGUF files and the exact converted Whisper large-v3 files.
The amd64 runtime recovery asset is
[`frozen-runtime-9888.tar.zst`](docker-retention.md).

Provision the Arm Surya backend with the source archive
`llama-b11429-src.tar.gz` from [llama.cpp b11429](https://github.com/ggml-org/llama.cpp/releases/tag/b11429).
The source SHA-256 is
`0487b2e58d0f87c50def234ebda5dd8c1ab6c7afbc440ebef0080203110db6d7`.
The native backend build uses the same version and commit `d81235049` with
Armv8.2-A dot-product instructions. Verify the executable against the
[Arm Surya manifest](../../src/execution/adapters/surya-runtime-manifest-arm64.json).
The private tested executable can be used directly if a source rebuild produces
different bytes.

```sh
# Run from the checkout, with MODEL_DIR, extracted source directory LLAMA_SRC and BACKEND_DIR absolute paths.
docker buildx build --platform linux/arm64 --output "type=local,dest=$BACKEND_DIR" \
  -f ops/Dockerfile.surya-arm64 "$LLAMA_SRC"
install -D "$BACKEND_DIR/llama-server" "$MODEL_DIR/surya-runtime/backend/llama-server"
cp src/execution/adapters/surya-runtime-manifest-arm64.json "$MODEL_DIR/surya-runtime/manifest.json"
docker buildx build --platform linux/arm64 --load --provenance=false \
  --build-context "models=$MODEL_DIR" -f Dockerfile.arm64-runtime \
  -t personal-platform:runtime-arm64-candidate .
docker image inspect -f '{{.Os}}/{{.Architecture}} {{.Id}} {{json .RepoDigests}}' \
  personal-platform:runtime-arm64-candidate
```

The pinned image is required for exact identity. System and Python dependency
repositories can change between builds. A candidate with a different digest
requires runtime and canonical acceptance verification before adopting its pin.
Keep the image and model inputs private.
