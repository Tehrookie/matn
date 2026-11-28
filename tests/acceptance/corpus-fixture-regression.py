"""Real PDF source regressions for all eight corrected text cases; use pinned image Python."""
import importlib.util
import pathlib
import tempfile
from pypdf import PdfReader

spec = importlib.util.spec_from_file_location("generator", pathlib.Path(__file__).with_name("generate_digital_corpus_v2.py"))
generator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(generator)
expected_by_case = {
    "core-extract-en-prose": [["Personal Processing Platform acceptance corpus.",
        "Deterministic digital English prose for extraction measurement.",
        "The third line closes the single column page."]],
    "core-extract-en-report": [["Second digital English document for the corpus.",
        "Independent documents are required for critical risk coverage.",
        "This case is a holdout reserved from threshold derivation."]],
    "core-extract-mixed-pages": [["Digital page of a mixed document.",
        "The following page carries raster content only."], []],
    "core-extract-mixed-raster": [["صفحة رقمية عربية", "الصفحة الثانية مصورة"], []],
    "core-extract-rtl-arabic": [["تقرير عن المستندات العربية", "السطر الثاني من الصفحة", "السطر الثالث من الصفحة"]],
    "core-extract-bidi-lines": [["Invoice رقم 10045", "Balance الرصيد 250.75 USD", "Due date تاريخ الاستحقاق"]],
    "core-extract-recovered-xref": [["Recovered page one line one", "Recovered page one line two"],
        ["Recovered page two line one", "Recovered page two line two"]],
    "core-extract-recovered-trailer": [["Second recovery document page one"],
        ["Second recovery document page two"], ["Second recovery document page three"]],
}
# pdfplumber preserves the PDF's logical character order for mixed scripts; pypdf's
# text presentation may reorder Arabic runs. This independent check reads source bytes.
import pdfplumber
import pikepdf
import io
for case_id, expected in expected_by_case.items():
    with tempfile.TemporaryDirectory() as directory:
        path = str(pathlib.Path(directory) / "case.pdf")
        generator.CORPUS_DOCUMENTS[case_id](path)
        original = pathlib.Path(path).read_bytes()
        generator.CORPUS_DOCUMENTS[case_id](path)
        assert pathlib.Path(path).read_bytes() == original, "v2 must produce stable fixture digests"
        if "recovered" in case_id:
            # Prove the input still requires declared recovery. Acceptance exercises HTTP.
            try:
                PdfReader(path, strict=True)
            except Exception:
                pass
            else:
                raise AssertionError("recovery fixture unexpectedly became a valid PDF")
            with pikepdf.open(path) as recovered:
                out = io.BytesIO()
                recovered.save(out)
                original = out.getvalue()
        with pdfplumber.open(io.BytesIO(original)) as pdf:
            actual = [page.extract_text(use_text_flow=True).splitlines() for page in pdf.pages]
        assert actual == expected, {"case": case_id, "expected": expected, "actual": actual}
print("8 digital fixture source regressions passed")
