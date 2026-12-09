// Stamp library for plan markup. Edit this list to add your own symbols.
// shape: circle | square | triangle | hex | pill
export const STAMP_GROUPS = [
  {
    name: 'Security',
    stamps: [
      { id: 'cam', label: 'CAM', title: 'CCTV camera', shape: 'circle', color: '#1f6feb' },
      { id: 'rdr', label: 'RDR', title: 'Card reader', shape: 'circle', color: '#1f6feb' },
      { id: 'pir', label: 'PIR', title: 'Motion detector', shape: 'circle', color: '#1f6feb' },
      { id: 'dc', label: 'DC', title: 'Door contact', shape: 'circle', color: '#1f6feb' },
      { id: 'rex', label: 'REX', title: 'Request to exit', shape: 'circle', color: '#1f6feb' },
      { id: 'ml', label: 'ML', title: 'Maglock / strike', shape: 'circle', color: '#1f6feb' },
      { id: 'kp', label: 'KP', title: 'Keypad', shape: 'circle', color: '#1f6feb' },
      { id: 'sir', label: 'SIR', title: 'Siren / strobe', shape: 'circle', color: '#1f6feb' },
      { id: 'int', label: 'INT', title: 'Intercom', shape: 'circle', color: '#1f6feb' },
      { id: 'pnl', label: 'PNL', title: 'Panel / controller', shape: 'hex', color: '#1f6feb' },
    ],
  },
  {
    name: 'Electrical',
    stamps: [
      { id: 'gpo', label: 'GPO', title: 'Power outlet', shape: 'square', color: '#c2410c' },
      { id: 'lt', label: 'LT', title: 'Light', shape: 'square', color: '#c2410c' },
      { id: 'sw', label: 'SW', title: 'Switch', shape: 'square', color: '#c2410c' },
      { id: 'data', label: 'DATA', title: 'Data point', shape: 'square', color: '#c2410c' },
      { id: 'smk', label: 'SMK', title: 'Smoke detector', shape: 'square', color: '#c2410c' },
      { id: 'ev', label: 'EV', title: 'EV charger', shape: 'square', color: '#c2410c' },
      { id: 'hp', label: 'HP', title: 'Heat pump', shape: 'square', color: '#c2410c' },
      { id: 'db', label: 'DB', title: 'Distribution board', shape: 'hex', color: '#c2410c' },
    ],
  },
  {
    name: 'Status',
    stamps: [
      { id: 'ok', label: '✓ DONE', title: 'Done / installed', shape: 'pill', color: '#15803d' },
      { id: 'fix', label: '✗ FIX', title: 'Defect / fix required', shape: 'pill', color: '#dc2626' },
      { id: 'rfi', label: '? RFI', title: 'Question / RFI', shape: 'pill', color: '#b45309' },
      { id: 'asb', label: 'AS-BUILT', title: 'As-built change', shape: 'pill', color: '#7c3aed' },
      { id: 'hold', label: 'HOLD', title: 'On hold', shape: 'pill', color: '#475569' },
      { id: 'warn', label: '!', title: 'Hazard / attention', shape: 'triangle', color: '#dc2626' },
    ],
  },
];

export const STAMPS = Object.fromEntries(STAMP_GROUPS.flatMap((g) => g.stamps).map((s) => [s.id, s]));

const escXml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Returns SVG markup for a stamp centred at (cx, cy) with height `size` (in the SVG's units).
export function stampSvg(stampId, cx, cy, size, colorOverride) {
  const s = STAMPS[stampId] || { label: '?', shape: 'circle', color: '#475569' };
  const c = colorOverride || s.color;
  const r = size / 2;
  const sw = size * 0.08;
  const label = escXml(s.label);
  const fs = s.shape === 'pill' ? size * 0.5 : size * (s.label.length > 3 ? 0.28 : s.label.length > 2 ? 0.34 : 0.42);
  let shape;
  let w = size;
  switch (s.shape) {
    case 'square':
      shape = `<rect x="${cx - r}" y="${cy - r}" width="${size}" height="${size}" rx="${size * 0.12}" fill="#fff" stroke="${c}" stroke-width="${sw}"/>`;
      break;
    case 'triangle': {
      const h = size;
      shape = `<path d="M${cx} ${cy - h * 0.55} L${cx + h * 0.6} ${cy + h * 0.45} L${cx - h * 0.6} ${cy + h * 0.45} Z" fill="#fff" stroke="${c}" stroke-width="${sw}" stroke-linejoin="round"/>`;
      break;
    }
    case 'hex': {
      const pts = [];
      for (let i = 0; i < 6; i++) { const a = Math.PI / 3 * i; pts.push(`${cx + r * 1.08 * Math.cos(a)},${cy + r * 1.08 * Math.sin(a)}`); }
      shape = `<polygon points="${pts.join(' ')}" fill="#fff" stroke="${c}" stroke-width="${sw}" stroke-linejoin="round"/>`;
      break;
    }
    case 'pill': {
      w = Math.max(size * 1.6, fs * 0.62 * s.label.length + size * 0.7);
      shape = `<rect x="${cx - w / 2}" y="${cy - r * 0.8}" width="${w}" height="${size * 0.8}" rx="${size * 0.4}" fill="#fff" stroke="${c}" stroke-width="${sw}"/>`;
      break;
    }
    default:
      shape = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff" stroke="${c}" stroke-width="${sw}"/>`;
  }
  const ty = s.shape === 'triangle' ? cy + size * 0.2 : cy;
  return `${shape}<text x="${cx}" y="${ty}" fill="${c}" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-weight="700" font-size="${fs}" text-anchor="middle" dominant-baseline="central">${label}</text>`;
}

// Width/height of a stamp of given size, for hit-testing and selection boxes.
export function stampBox(stampId, size) {
  const s = STAMPS[stampId];
  if (s?.shape === 'pill') {
    const fs = size * 0.5;
    return { w: Math.max(size * 1.6, fs * 0.62 * s.label.length + size * 0.7), h: size * 0.8 };
  }
  return { w: size * 1.2, h: size * 1.1 };
}
