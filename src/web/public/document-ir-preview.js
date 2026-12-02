import { ui } from "./locale.js";
function cellText(cell, version) {
  if (version === "document-ir-v1" && typeof cell === "string" && cell.length) return cell;
  if (version === "document-ir-v2" && cell && typeof cell === "object") {
    if (cell.kind === "Blank" && Object.keys(cell).length === 1) return "";
    if (cell.kind === "Text" && typeof cell.text === "string" && cell.text.length
      && Object.keys(cell).length === 2) return cell.text;
  }
  throw new Error("invalid_document_ir_table");
}

/** Convert approved Document IR v1/v2 into display blocks in page reading order. */
export function documentIrPreviewBlocks(documentIr) {
  if (documentIr?.schemaVersion === "document-ir-v3") return previewV3(documentIr);
  if (!["document-ir-v1", "document-ir-v2"].includes(documentIr?.schemaVersion) || !Array.isArray(documentIr.pages)
    || !Array.isArray(documentIr.elements) || !Array.isArray(documentIr.regions)) {
    throw new Error("invalid_document_ir");
  }
  const elements = new Map(documentIr.elements.map((element) => [element.id, element]));
  const regions = new Map(documentIr.regions.map((region) => [region.id, region]));
  const blocks = [];
  for (const page of documentIr.pages) {
    for (const regionId of page.readingOrder ?? []) {
      const element = elements.get(regions.get(regionId)?.elementId);
      if (!element) continue;
      if (element.kind === "Table" && element.table) {
        const { columns, rows, rowRegionIds } = element.table;
        if (!Number.isSafeInteger(columns) || columns < 1 || !Array.isArray(rows)
          || !Array.isArray(rowRegionIds) || rowRegionIds.length !== rows.length
          || rows.some((row) => !Array.isArray(row) || row.length !== columns)
          || rowRegionIds.some((id) => typeof id !== "string" || regions.get(id)?.elementId !== element.id)) {
          throw new Error("invalid_document_ir_table");
        }
        if (!rows.length) {
          if (element.regionIds?.[0] === regionId) {
            blocks.push({ kind: "empty-table", page: page.label ?? page.index });
          }
          continue;
        }
        const textRows = rows.map((row) => row.map((cell) => cellText(cell, documentIr.schemaVersion)));
        const regionRows = textRows.filter((_, index) => index > 0 && rowRegionIds[index] === regionId);
        if (!regionRows.length && rowRegionIds[0] !== regionId) continue;
        blocks.push({ kind: "table", page: page.label ?? page.index,
          rows: [textRows[0], ...regionRows] });
      } else if (Array.isArray(element.textRuns) && element.textRuns.length) {
        const text = element.textRuns.filter((run) => run.regionId === undefined || run.regionId === regionId)
          .map((run) => run.text).join("");
        if (!text) continue;
        blocks.push({ kind: element.kind === "Heading" ? "heading" : "text",
          text });
      }
    }
  }
  return blocks;
}

function previewV3(ir) {
  if (!Array.isArray(ir.pages) || !Array.isArray(ir.elements) || !Array.isArray(ir.regions) || !Array.isArray(ir.relations)) throw new Error("invalid_document_ir");
  const elements = new Map(ir.elements.map(e => [e.id, e]));
  const regions = new Map(ir.regions.map(r => [r.id, r]));
  const blocks = [];
  for (const relation of ir.relations) {
    if (!elements.has(relation.fromElementId) || !elements.has(relation.toElementId)
      || relation.fromElementId === relation.toElementId) throw new Error("invalid_element_relation_reference");
  }
  for (const page of ir.pages) for (const id of page.readingOrder) {
    const region = regions.get(id), element = elements.get(region?.elementId);
    if (!element || region.pageIndex !== page.index) throw new Error("invalid_document_ir");
    const provenance = { page: page.label ?? page.index, pageIndex: page.index, regionId: id, elementId: element.id };
    const relations = ir.relations.filter(r => r.fromElementId === element.id || r.toElementId === element.id);
    if (element.kind === "Table") {
      const table = element.table;
      if (!table || !Number.isSafeInteger(table.columns) || table.columns < 1 || !Array.isArray(table.rows)
        || table.rows.length * table.columns > 1_000_000 || table.rowRegionIds?.length !== table.rows.length) throw new Error("invalid_document_ir_table");
      const occupied = new Set();
      for (const [r, row] of table.rows.entries()) {
        if (!Array.isArray(row) || regions.get(table.rowRegionIds[r])?.elementId !== element.id) throw new Error("invalid_document_ir_table");
        for (const cell of row) {
          if (!cell || ![cell.row, cell.column, cell.rowSpan, cell.columnSpan].every(Number.isSafeInteger)
            || cell.row !== r || cell.column < 0 || cell.rowSpan < 1 || cell.columnSpan < 1
            || r + cell.rowSpan > table.rows.length || cell.column + cell.columnSpan > table.columns
            || (cell.kind === "Text" ? typeof cell.text !== "string" || !cell.text : cell.kind !== "Blank" || cell.text !== undefined)) throw new Error("invalid_document_ir_table");
          for (let rr = r; rr < r + cell.rowSpan; rr++) for (let cc = cell.column; cc < cell.column + cell.columnSpan; cc++) {
            const slot = rr * table.columns + cc;
            if (occupied.has(slot) || table.rowRegionIds[rr] !== table.rowRegionIds[r]) throw new Error("invalid_document_ir_table");
            occupied.add(slot);
          }
        }
      }
      if (occupied.size !== table.rows.length * table.columns) throw new Error("invalid_document_ir_table");
      const rows = table.rows.filter((_, r) => table.rowRegionIds[r] === id)
        .map(row => [...row].sort((a, b) => a.column - b.column).map(cell => ({
          text: cell.kind === "Text" ? cell.text : "", rowSpan: cell.rowSpan, columnSpan: cell.columnSpan,
        })));
      blocks.push({ kind: rows.length ? "spanned-table" : "empty-table", ...provenance, relations, rows,
        continued: element.regionIds?.[0] !== id });
    } else if (element.kind === "Image") {
      const image = element.image;
      if (!image?.artifactId || !image.contentDescriptor || regions.get(image.provenance?.regionId)?.elementId !== element.id) throw new Error("invalid_document_ir_image");
      blocks.push({ kind: "image", ...provenance, relations, image });
    } else {
      const text = element.textRuns.filter(r => r.regionId === undefined || r.regionId === id).map(r => r.text).join("");
      if (text) blocks.push({ kind: element.kind === "Heading" ? "heading" : "text", text, ...provenance, relations });
    }
  }
  return blocks;
}

export function renderDocumentIr(preview, documentIr) {
  preview.replaceChildren();
  let blocks;
  try { blocks = documentIrPreviewBlocks(documentIr); }
  catch { preview.textContent = ui("Document IR غير صالحة للعرض."); return; }
  preview.removeAttribute("role");
  for (const block of blocks) {
    if (block.pageIndex !== undefined) {
      const source = document.createElement("p");
      source.className = "document-source";
      source.textContent = ui("صفحة {0} · {1}{2}", block.page, block.regionId, block.continued ? ui(" · جدول مستمر") : "");
      preview.appendChild(source);
    }
    if (block.kind === "empty-table") {
      const note = document.createElement("p");
      note.textContent = ui("Document IR تحتوي جدولًا بلا صفوف في الصفحة {0}.", block.page);
      preview.appendChild(note);
    } else if (block.kind === "image") {
      const figure = document.createElement("figure");
      const caption = document.createElement("figcaption");
      caption.textContent = ui("صورة {0}×{1} · Artifact {2}", block.image.width, block.image.height, block.image.artifactId);
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = ui("عرض الصورة");
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const descriptor = block.image.contentDescriptor;
          const grantResponse = await fetch(`/api/artifacts/${encodeURIComponent(block.image.artifactId)}/download-grants`, {
            method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify({ representation: "original", maximumBytes: descriptor.sizeBytes }),
          });
          if (!grantResponse.ok) throw new Error("image_unavailable");
          const grant = await grantResponse.json();
          const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, { headers: { "x-download-token": grant.token }, cache: "no-store" });
          if (!response.ok) throw new Error("image_unavailable");
          const blob = await response.blob();
          if (blob.type !== "image/png" || blob.size !== descriptor.sizeBytes) throw new Error("image_unavailable");
          const image = document.createElement("img");
          image.alt = ui("صورة المستند المعتمدة");
          image.width = block.image.width; image.height = block.image.height;
          image.style.maxWidth = "100%"; image.style.height = "auto";
          const url = URL.createObjectURL(blob);
          image.onload = image.onerror = () => URL.revokeObjectURL(url);
          image.src = url;
          figure.prepend(image);
          button.remove();
        } catch { button.disabled = false; button.textContent = ui("تعذر تحميل الصورة؛ أعد المحاولة"); }
      });
      figure.append(caption, button);
      preview.appendChild(figure);
    } else if (block.kind === "table" || block.kind === "spanned-table") {
      const scroll = document.createElement("div");
      scroll.className = "document-table-scroll";
      scroll.setAttribute("tabindex", "0");
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", ui("جدول من Document IR، صفحة {0}", block.page));
      const table = document.createElement("table");
      table.className = "document-table";
      if (block.kind === "spanned-table") {
        table.setAttribute("dir", "ltr");
        const body = document.createElement("tbody");
        for (const cells of block.rows) {
          const row = document.createElement("tr");
          for (const item of cells) {
            const cell = document.createElement("td");
            cell.textContent = item.text;
            cell.rowSpan = item.rowSpan; cell.colSpan = item.columnSpan;
            cell.setAttribute("dir", "auto");
            row.appendChild(cell);
          }
          body.appendChild(row);
        }
        table.appendChild(body);
      } else {
      const head = document.createElement("thead");
      const header = document.createElement("tr");
      for (const cellText of block.rows[0]) {
        const cell = document.createElement("th");
        cell.setAttribute("scope", "col");
        cell.textContent = cellText;
        header.appendChild(cell);
      }
      head.appendChild(header);
      const body = document.createElement("tbody");
      for (const cells of block.rows.slice(1)) {
        const row = document.createElement("tr");
        for (const cellText of cells) {
          const cell = document.createElement("td");
          cell.textContent = cellText;
          row.appendChild(cell);
        }
        body.appendChild(row);
      }
      table.append(head, body);
      }
      scroll.appendChild(table);
      preview.appendChild(scroll);
    } else {
      const text = document.createElement(block.kind === "heading" ? "h4" : "p");
      text.textContent = block.text;
      text.setAttribute("dir", "auto");
      preview.appendChild(text);
    }
    for (const relation of block.relations ?? []) {
      const note = document.createElement("p");
      note.textContent = `${relation.type}: ${relation.fromElementId} → ${relation.toElementId}`;
      preview.appendChild(note);
    }
  }
  if (!blocks.some((block) => block.kind === "table" || block.kind === "spanned-table" || block.kind === "empty-table")) {
    const note = document.createElement("p");
    note.textContent = ui("لا يوجد جدول في Document IR لهذه النتيجة.");
    preview.appendChild(note);
  }
  if (!blocks.length) preview.textContent = ui("Document IR لا تحتوي محتوى قابلًا للعرض.");
}
