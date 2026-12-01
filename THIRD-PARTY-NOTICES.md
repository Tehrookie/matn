# Third-party notices and test material

The project's original source is covered by the [MIT license](LICENSE). The following material has separate provenance.

| Material | Source and terms |
| --- | --- |
| Surya OCR prompt in `src/execution/adapters/surya_pdf.py` and image scaling in `surya_preprocess.py` | Adapted into the local CPU/PDF adapter from datalab-to/surya at `a2363d3311773a2b6145a40458043211c50c52f4`. The upstream Apache License 2.0 text accompanies this source. [Upstream revision](https://github.com/datalab-to/surya/tree/a2363d3311773a2b6145a40458043211c50c52f4) · [Included license](LICENSE-Surya) |
| Arabic interface fonts | Amiri and Noto Sans Arabic, distributed locally under the SIL Open Font License. [Amiri license](src/web/public/fonts/Amiri-OFL.txt) · [Noto Sans Arabic license](src/web/public/fonts/NotoSansArabic-OFL.txt) |
| Arabic and mixed speech WAVs | Project acceptance fixtures published with the rights holder's permission. The silence fixture is generated PCM silence. |
| Retrieval and readiness fixtures | Synthetic texts, replay data prepared for behavioral tests, and synthetic contract records. The public fixture index lists paths and hashes. [Fixture documentation](tests/fixtures/review-baselines/README.md) |
| npm dependencies | The lockfile pins the packages installed by npm. The packages carry their own licenses and notices. [Lockfile](package-lock.json) |

## Separately provisioned runtime

The public source includes build recipes and revision manifests. Images, converted models, GGUF files and native backends are distributed separately by their respective custodians under their applicable terms. Preserve their licenses and notices when provisioning. In particular, the pinned Surya weights carry the modified AI-Pubs OpenRAIL-M terms and its backend has a separate MIT license. The project MIT grant covers the project's own contributions. [Surya component manifest](src/execution/adapters/surya-runtime-manifest.json) · [Whisper manifest](src/execution/adapters/whisper-runtime-manifest.json) · [amd64 provisioning recipe](Dockerfile.runtime) · [Arm64 provisioning recipe](Dockerfile.arm64-runtime)
