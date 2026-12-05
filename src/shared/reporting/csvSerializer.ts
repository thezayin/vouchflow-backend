const FORMULA_PREFIXES = ['=', '+', '-', '@', '\t', '\r'];

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }

  let str =
    value instanceof Date ? value.toISOString() : String(value);

  // Neutralize spreadsheet formula injection
  if (str.length > 0 && FORMULA_PREFIXES.includes(str[0])) {
    str = `'${str}`;
  }

  if (
    str.includes('"') ||
    str.includes(',') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

export function serializeToCsv(
  headers: string[],
  rows: Array<Record<string, unknown>>
): string {
  const headerLine = headers.map((h) => escapeCsvCell(h)).join(',');
  const dataLines = rows.map((row) =>
    headers.map((header) => escapeCsvCell(row[header])).join(',')
  );
  return [headerLine, ...dataLines].join('\r\n');
}