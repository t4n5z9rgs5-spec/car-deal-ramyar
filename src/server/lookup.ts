export function parseLookup(raw: string): { id?: string; regno?: string; text: string } {
  const text = raw.trim();
  const item = text.match(/blocket\.se\/(?:mobility\/)?item\/(\d+)/i);
  if (item) return { id: item[1], text };
  if (/^\d{6,}$/.test(text)) return { id: text, text };
  const regno = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^[A-Z]{3}\d{2}[A-Z0-9]$/.test(regno) || /^[A-Z]{3}\d{3}$/.test(regno)) return { regno, text };
  return { text };
}
