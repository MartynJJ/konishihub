// A small Markdown reader for agent-written text. It builds elements and text nodes
// only, never HTML strings, so nothing in a document can become markup or script.
const node = (tag, ...children) => {
  const element = document.createElement(tag);
  element.append(...children);
  return element;
};

function inline(text) {
  const out = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const [whole, code, bold, label, target] = match;
    out.push(text.slice(last, match.index));
    last = match.index + whole.length;
    if (code) out.push(node('code', code));
    else if (bold) out.push(node('strong', bold));
    else if (/^https?:\/\//.test(target)) {
      // Show where an outside link really goes.
      out.push(Object.assign(node('a', label), { href: target, rel: 'noreferrer noopener', target: '_blank' }), ` (${new URL(target, 'https://invalid').host})`);
    } else if (/^\/(agents|shared|projects)\//.test(target)) {
      out.push(Object.assign(node('a', label), { href: `#doc${target}` }));
    } else out.push(whole);
  }
  out.push(text.slice(last));
  return out;
}

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const BLOCK = /^(#{1,6}\s|```|\s*([-*]|\d+\.)\s|\|)/;

export function markdown(source) {
  const lines = source.split('\n');
  const root = Object.assign(node('div'), { className: 'markdown' });
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const heading = /^(#{1,6})\s+(.*)/.exec(line);
    const item = /^\s*([-*]|\d+\.)\s+/.exec(line);
    if (line.startsWith('```')) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      i++;
      root.append(node('pre', code.join('\n')));
    } else if (heading) {
      // Page titles use h2, so document headings start below them.
      root.append(node(`h${Math.min(heading[1].length + 2, 6)}`, ...inline(heading[2])));
      i++;
    } else if (item) {
      const list = node(/\d/.test(item[1]) ? 'ol' : 'ul');
      for (; i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) {
        list.append(node('li', ...inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''))));
      }
      root.append(list);
    } else if (line.startsWith('|') && /^\|[\s:|-]+$/.test(lines[i + 1] ?? '')) {
      const table = node('table', node('tr', ...cells(line).map((c) => node('th', ...inline(c)))));
      for (i += 2; i < lines.length && lines[i].startsWith('|'); i++) {
        table.append(node('tr', ...cells(lines[i]).map((c) => node('td', ...inline(c)))));
      }
      root.append(table);
    } else if (!line.trim()) {
      i++;
    } else {
      const text = [line];
      for (i++; i < lines.length && lines[i].trim() && !BLOCK.test(lines[i]); i++) text.push(lines[i]);
      root.append(node('p', ...inline(text.join(' '))));
    }
  }
  return root;
}
