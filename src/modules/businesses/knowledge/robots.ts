/**
 * Minimal robots.txt (RFC 9309) evaluator: the group for our agent token, else `*`;
 * longest matching rule wins, Allow wins ties; `*` and `$` wildcards supported.
 */
export type RobotsRules = { allow: string[]; disallow: string[] };

export function parseRobots(txt: string, agentToken = 'raqimobot'): RobotsRules {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasAgent = false;
  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(); const val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], allow: [], disallow: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'allow' && val) cur.allow.push(val);
    if (key === 'disallow' && val) cur.disallow.push(val);
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && agentToken.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  return { allow: chosen.flatMap((g) => g.allow), disallow: chosen.flatMap((g) => g.disallow) };
}

function matchLen(rule: string, path: string): number {
  const anchored = rule.endsWith('$');
  const body = anchored ? rule.slice(0, -1) : rule;
  const re = new RegExp('^' + body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''));
  return re.test(path) ? body.length : -1;
}

export function robotsAllows(rules: RobotsRules, pathWithQuery: string): boolean {
  let best = -1; let allowed = true;
  for (const r of rules.disallow) { const n = matchLen(r, pathWithQuery); if (n > best) { best = n; allowed = false; } }
  for (const r of rules.allow) { const n = matchLen(r, pathWithQuery); if (n >= best && n >= 0) { best = n; allowed = true; } }
  return allowed;
}
