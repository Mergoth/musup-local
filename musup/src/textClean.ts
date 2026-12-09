const NAMED_HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&iexcl;": "¡",
  "&iquest;": "¿",
  "&euro;": "€",
  "&ordm;": "º",
  "&ordf;": "ª",
  "&laquo;": "«",
  "&raquo;": "»",
  "&ndash;": "–",
  "&mdash;": "—",
  "&hellip;": "…",
  "&copy;": "©",
  "&reg;": "®",
  "&aacute;": "á",
  "&eacute;": "é",
  "&iacute;": "í",
  "&oacute;": "ó",
  "&uacute;": "ú",
  "&ntilde;": "ñ",
  "&uuml;": "ü",
  "&ccedil;": "ç",
  "&Aacute;": "Á",
  "&Eacute;": "É",
  "&Iacute;": "Í",
  "&Oacute;": "Ó",
  "&Uacute;": "Ú",
  "&Ntilde;": "Ñ",
  "&Uuml;": "Ü",
  "&Ccedil;": "Ç",
  "&agrave;": "à",
  "&egrave;": "è",
  "&igrave;": "ì",
  "&ograve;": "ò",
  "&ugrave;": "ù",
  "&Agrave;": "À",
  "&Egrave;": "È",
  "&Igrave;": "Ì",
  "&Ograve;": "Ò",
  "&Ugrave;": "Ù",
};

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input
    .replace(/&[a-zA-Z]+;/g, (entity) => NAMED_HTML_ENTITIES[entity] ?? entity)
    .replace(/&#(\d+);/g, (_match, code) => {
      const num = Number(code);
      return Number.isInteger(num) && num >= 0 && num <= 0x10ffff
        ? String.fromCodePoint(num)
        : _match;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => {
      const num = parseInt(hex, 16);
      return Number.isInteger(num) && num >= 0 && num <= 0x10ffff
        ? String.fromCodePoint(num)
        : _match;
    });
}

const KEY_FACT_LINE_RE =
  /^\s*[-*•]?\s*(?:Dates?|Times?|Prices?|Places?|Phone numbers?|Deadlines?|People)\s*:\s*(.+?)\s*$/gim;
const EMPTY_FACT_VALUE_RE = /^(?:none|n\/a|ninguno|ninguna|no|—|–|-)$/i;

function isDecorativePictureBlock(block: string): boolean {
  if (/Key facts:\s*(?:\n\s*[-*•]?\s*)?None\b/i.test(block)) {
    return true;
  }

  const values: string[] = [];
  KEY_FACT_LINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KEY_FACT_LINE_RE.exec(block)) !== null) {
    values.push(match[1]!.trim());
  }

  return values.length >= 2 && values.every((v) => EMPTY_FACT_VALUE_RE.test(v));
}

// Removes vision-OCR blocks for decorative pictures (posters/stickers/cards with no key facts).
export function stripDecorativePictureText(input: string): string {
  if (!input || !input.includes("[picture")) return input;

  // Split into segments starting at standalone `[picture]` / `[picture: ...]` / `[pdf` / `[voice note` / `Caption:`
  const lines = input.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\[picture(?::[^\]]*)?\]/.test(line)) {
      const blockLines = [line];
      i += 1;
      while (
        i < lines.length &&
        !/^\[(picture|pdf|voice note)(?::[^\]]*)?\]/.test(lines[i]!) &&
        !/^Caption:\s*/.test(lines[i]!)
      ) {
        blockLines.push(lines[i]!);
        i += 1;
      }
      const block = blockLines.join("\n");
      if (!isDecorativePictureBlock(block)) {
        out.push(block);
      }
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
