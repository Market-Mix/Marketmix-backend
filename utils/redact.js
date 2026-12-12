const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.redact = (text, names = []) => {
  let out = String(text || '').normalize('NFC')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[link]')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{5,}\d/g, '[number]');
  const parts = names.flatMap(n => String(n || '').normalize('NFC').split(/\s+/)).filter(n => n.length > 2);
  for (const n of parts) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{M}])${esc(n)}(?![\\p{L}\\p{M}])`, 'giu'), '[name]');
  }
  return out;
};
