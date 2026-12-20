export const columns = [
  "supplier_name",
  "supplier_email",
  "sku",
  "lead_time_days",
  "moq",
  "minimum_order_value",
  "currency",
  "notes",
];
export function parseCSV(text: string) {
  if (typeof text !== "string" || text.length > 500000 || text.includes("\0"))
    throw Error("Use a UTF-8 CSV under 500 KB.");
  const rows: string[][] = [];
  let cell = "",
    row: string[] = [],
    quoted = false,
    closed = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? "\n";
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === "," || ch === "\n" || ch === "\r") {
      row.push(cell);
      cell = "";
      closed = false;
      if (row.length > columns.length) throw Error("Unsupported extra column");
      if (ch !== ",") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        if (row.length > 1 || row[0].length) rows.push(row);
        row = [];
      }
    } else if (closed) throw Error("Unexpected text after quoted cell");
    else if (ch === '"' && !cell) quoted = true;
    else if (ch === '"') throw Error("Unexpected quote");
    else cell += ch;
  }
  if (quoted || rows.length < 2 || rows.length > 501)
    throw Error("Check quotes and include 1–500 data rows.");
  return rows;
}
const risky = /^[\s\u0000-\u001f\uFEFF]*[=+@\-＝＋＠－]|^[\t\r\n]/;
export function asCSV(rows: unknown[][]) {
  return (
    "\uFEFF" +
    [columns, ...rows]
      .map((row) =>
        row
          .map((v) => {
            const s = String(v ?? "");
            return (
              '"' +
              (risky.test(s) || s.startsWith("'") ? "'" : "") +
              s.replaceAll('"', '""') +
              '"'
            );
          })
          .join(","),
      )
      .join("\r\n") +
    "\r\n"
  );
}
export function fromCell(s: string) {
  return s.startsWith("'") && (risky.test(s.slice(1)) || s[1] === "'")
    ? s.slice(1)
    : s;
}
