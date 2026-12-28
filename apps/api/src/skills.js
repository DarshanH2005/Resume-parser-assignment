// Each row starts with the display name. Match entire labels only.
const skillNames = [
  ['React', 'ReactJS', 'React.js', 'React JS'],
  ['Next.js', 'NextJS', 'Next JS'],
  ['Node.js', 'NodeJS', 'Node JS'],
  ['Express', 'ExpressJS', 'Express.js', 'Express JS'],
  ['Vue.js', 'VueJS', 'Vue JS'],
  ['JavaScript', 'JS', 'Java Script', 'ECMAScript'],
  ['TypeScript', 'TS', 'Type Script'],
  ['PostgreSQL', 'Postgres'],
  ['Kubernetes', 'K8s'],
  ['AWS', 'Amazon Web Services'],
  ['Google Cloud', 'Google Cloud Platform', 'GCP'],
  ['Azure', 'Microsoft Azure'],
  ['C#', 'C Sharp', 'CSharp'],
  ['.NET', 'Dotnet', 'Dot Net'],
];

const aliases = new Map();
for (const names of skillNames) {
  for (const name of names) aliases.set(name.toLowerCase(), names[0]);
}

export function mentionsSkill(quote, skill) {
  const names = skillNames.find(row => row[0] === skill) ?? [skill];
  return names.some(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[^\\p{L}\\p{N}_])' + escaped + '(?![\\p{L}\\p{N}_])', 'iu').test(quote);
  });
}

export function normalizeSkills(skills) {
  const unique = new Map();
  for (const skill of skills) {
    const label = skill.trim().replace(/\s+/g, ' ');
    if (!label) continue;

    const name = aliases.get(label.toLowerCase()) ?? label;
    const key = name.toLowerCase();
    if (!unique.has(key)) unique.set(key, name);
  }
  return [...unique.values()];
}
