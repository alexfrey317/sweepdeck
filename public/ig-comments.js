// Pure deterministic-capable Instagram giveaway checklist & random comment/tag generator.

export const DEFAULT_IG_COMMENTS = [
  'Would love to win this!',
  'Entering for a chance to win!',
  'Count me in for this giveaway!',
  'Fingers crossed for this one!',
  'Such an awesome giveaway!',
];

export function parseIgFriends(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[\s,;]+/)) {
    const clean = part.trim().replace(/^@+/, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`@${clean}`);
  }
  return out;
}

export function parseIgComments(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
  return lines.length ? lines : DEFAULT_IG_COMMENTS;
}

export function pickRandom(list, count, rng = Math.random) {
  const pool = [...list];
  const take = Math.max(0, Math.min(count, pool.length));
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rng() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, take);
}

export function parseIgChecklist(item) {
  const text = `${item.title || ''}\n${item.prize_summary || ''}\n${item.instructions || ''}`;
  const steps = [];
  const handles = [...new Set((text.match(/@[a-z0-9._]{2,30}/gi) || []).map(h => h.toLowerCase()))]
    .filter(h => h !== '@sweepsplease')
    .slice(0, 3);
  if (handles.length) steps.push(`Follow ${handles.join(' ')}`);
  else if (/\bfollow\b/i.test(text)) steps.push('Follow host');

  if (/\blike\b/i.test(text) || !steps.length) steps.push('Like post');

  const tagMatch = text.match(/tag\s+(\d+|a|one|two|three)\s+friend/i);
  const tagWords = { a: 1, one: 1, two: 2, three: 3 };
  const tagCount = tagMatch
    ? Math.min(3, Number(tagMatch[1]) || tagWords[tagMatch[1].toLowerCase()] || 1)
    : (/\b(tag|comment)\b/i.test(text) ? 1 : 0);
  const separateComments = /\b(separate comments?|per comment|each tag|one per|1 per|unlimited entries)\b/i.test(text);
  if (tagCount > 0) {
    steps.push(`Tag ${tagCount} friend${tagCount > 1 ? 's' : ''}${separateComments ? ' (separate)' : ''}`);
  }
  if (/\bstory|stories\b/i.test(text)) steps.push('Bonus: Story');
  if (/\blink in (?:our |their )?bio\b/i.test(text)) steps.push('Link in bio');
  return { steps, tagCount, separateComments };
}

export function generateIgComments({ friendsRaw = '', commentsRaw = '', tagCount = 1, separate = false, rng = Math.random } = {}) {
  const comments = parseIgComments(commentsRaw);
  const friends = parseIgFriends(friendsRaw);
  const n = Math.max(0, Math.min(3, Number(tagCount) || 0));

  if (n === 0 || !friends.length) {
    return [pickRandom(comments, 1, rng)[0]];
  }

  const pickedFriends = pickRandom(friends, n, rng);
  if (!separate) {
    const base = pickRandom(comments, 1, rng)[0];
    return [`${base} ${pickedFriends.join(' ')}`];
  }

  const pickedComments = pickRandom(comments, pickedFriends.length, rng);
  return pickedFriends.map((friend, i) => {
    const base = pickedComments[i] ?? pickRandom(comments, 1, rng)[0];
    return `${base} ${friend}`;
  });
}
