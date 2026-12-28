import { GENERIC_MIME_TYPES } from "./image.ts";

export function filePreviewDelimiter(file: { name: string; mimeType?: string }): "," | "\t" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "text/csv") return ",";
  if (mime === "text/tab-separated-values") return "\t";
  if (mime && mime !== "text/plain" && !GENERIC_MIME_TYPES.has(mime)) return null;
  if (/\.csv$/i.test(file.name)) return ",";
  if (/\.tsv$/i.test(file.name)) return "\t";
  return null;
}

export function parseDelimitedPreview(
  text: string,
  delimiter: "," | ";" | "\t",
  {
    maxRows = 100,
    maxColumns = 30,
    maxCellLength = 2000,
    detectCsv = true,
    stripBom = true,
    inputComplete = true,
  }: {
    maxRows?: number;
    maxColumns?: number;
    maxCellLength?: number;
    detectCsv?: boolean;
    stripBom?: boolean;
    inputComplete?: boolean;
  } = {},
) {
  if (delimiter === "," && detectCsv) {
    const detector = createCsvPreviewDetector({ stripBom });
    delimiter = detector.push(text) ?? detector.finish(inputComplete);
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let truncated = false;
  let rowStart = stripBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // At the start of a file, skip blank lines so the first nonempty record is the header.
  // Worker pages pass stripBom: false and can start on an interior blank record.
  while (stripBom && (text[rowStart] === "\r" || text[rowStart] === "\n")) rowStart++;
  let start = rowStart;
  const append = (end: number) => {
    if (start === end) return;
    // Keep one extra code unit to detect a surrogate pair across the limit.
    if (cell.length <= maxCellLength) {
      cell += text.slice(start, Math.min(end, start + maxCellLength + 1 - cell.length));
    } else truncated = true;
  };
  const endCell = (index: number) => {
    append(index);
    if (cell.length > maxCellLength) {
      let end = maxCellLength;
      const before = cell.charCodeAt(end - 1);
      const after = cell.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
      cell = cell.slice(0, end);
      truncated = true;
    }
    if (row.length < maxColumns) row.push(cell);
    else truncated = true;
    cell = "";
  };
  // Join two nonempty parts so V8 copies the slice instead of retaining the entire input.
  const copyCell = (value: string) => [value.charAt(0), value.slice(1)].join("");
  const result = (partial: boolean) => ({
    rows: partial ? rows.map((fields) => fields.map(copyCell)) : rows,
    truncated: partial,
  });
  const separator = delimiter.charCodeAt(0);
  for (let index = rowStart; index < text.length; index++) {
    if (quoted) {
      index = text.indexOf('"', index);
      if (index === -1) break;
      quoted = text[index + 1] === '"';
      if (quoted) index++;
      append(index);
      start = index + 1;
      continue;
    }
    const char = text.charCodeAt(index);
    if (char === 34 && cell === "") {
      append(index);
      quoted = cell === "";
      start = quoted ? index + 1 : index;
    } else if (char === separator || char === 10 || char === 13) {
      endCell(index);
      if (char !== separator) {
        rows.push(row);
        row = [];
        if (char === 13 && text[index + 1] === "\n") index++;
        rowStart = index + 1;
        if (rows.length === maxRows) return result(truncated || rowStart < text.length);
      }
      start = index + 1;
    }
  }
  if (rowStart < text.length) {
    endCell(text.length);
    rows.push(row);
  }
  return result(truncated || quoted);
}

// Push text until a delimiter is returned, or finish at the end of the sample. Records are
// compared with the header until one tells the two delimiters apart; a lasting tie keeps commas.
export function createCsvPreviewDetector({ stripBom = true } = {}) {
  let headerCommas = 0;
  let headerSemicolons = 0;
  let commas = 0;
  let semicolons = 0;
  let inHeader = true;
  let dataRecords = 0;
  let hasContent = false;
  let quote: "plain" | "quoted" | "closed" = "plain";
  let quotedRecordStart = false;
  let fieldStart = true;
  let afterCr = false;
  let first = true;

  function endRecord(): "," | ";" | undefined {
    const content = hasContent;
    const recordCommas = commas;
    const recordSemicolons = semicolons;
    hasContent = false;
    commas = 0;
    semicolons = 0;
    if (!content) return;
    if (inHeader) {
      inHeader = false;
      headerCommas = recordCommas;
      headerSemicolons = recordSemicolons;
      return headerSemicolons === 0 ? "," : undefined;
    }
    dataRecords++;
    if (recordSemicolons !== headerSemicolons) return ",";
    if (headerCommas === 0 || recordCommas !== headerCommas) return ";";
  }

  return {
    push(text: string): "," | ";" | undefined {
      if (text.length === 0) return;
      const start = first && stripBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
      first = false;
      for (let index = start; index < text.length; index++) {
        const char = text[index];
        if (afterCr) {
          afterCr = false;
          if (char === "\n") continue;
        }
        if (quote === "quoted") {
          hasContent = true;
          if (char === '"') quote = "closed";
          continue;
        }
        if (quote === "closed") {
          if (char === '"') {
            quote = "quoted";
            continue;
          }
          quote = "plain";
          // A record's first field is quoted under either delimiter, so what follows its close decides.
          if (quotedRecordStart) {
            quotedRecordStart = false;
            if (char === "," || char === ";") return char;
          }
        }
        if (char === "\n" || char === "\r") {
          const delimiter = endRecord();
          if (delimiter !== undefined) return delimiter;
          afterCr = char === "\r";
          fieldStart = true;
          continue;
        }
        const recordStart = !hasContent;
        hasContent = true;
        if (char === '"' && fieldStart) {
          quote = "quoted";
          quotedRecordStart = recordStart;
        } else if (char === ",") commas++;
        else if (char === ";") semicolons++;
        fieldStart = char === "," || char === ";";
      }
    },
    finish(inputComplete: boolean): "," | ";" {
      if (inputComplete && (inHeader || hasContent) && quote !== "quoted") {
        const delimiter = endRecord();
        if (delimiter !== undefined) return delimiter;
      }
      if (dataRecords > 0 || inHeader) return ",";
      if (inputComplete) return headerSemicolons > headerCommas ? ";" : ",";
      // Trust a comma-free header unless the partial record already rules it out.
      return headerCommas === 0 && semicolons <= headerSemicolons ? ";" : ",";
    },
  };
}
