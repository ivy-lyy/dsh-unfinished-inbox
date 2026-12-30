import fs from 'node:fs';

const [file, mode, arg] = process.argv.slice(2);
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const plugins = raw?.data?.plugins ?? raw?.plugins ?? [];
const re = new RegExp(arg, 'iu');
const hits = [];
for (const p of plugins) {
  const hay = [p.name, p.npm, p.url, p.description?.zh, p.description?.en, ...(p.category ?? [])].filter(Boolean).join(' ');
  if (!re.test(hay)) continue;
  hits.push({
    name: p.name,
    npm: p.npm,
    version: p.version,
    downloads: p.downloads,
    url: p.url,
    zh: String(p.description?.zh ?? '').slice(0, 520),
    en: String(p.description?.en ?? '').slice(0, 320),
  });
}
hits.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));
if (mode === 'names') {
  console.log(hits.map((h) => `${h.downloads ?? '-'}\t${h.npm ?? h.name}\t${h.name}`).join('\n'));
} else if (mode === 'brief') {
  console.log(hits.map((h) => `${h.downloads ?? '-'}\t${h.npm ?? h.name}\t${h.name}\n  ${h.zh}`).join('\n\n'));
} else {
  console.log(JSON.stringify({ count: hits.length, hits: hits.slice(0, 100) }, null, 2));
}
