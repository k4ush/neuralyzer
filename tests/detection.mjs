// Measure detection on synthetic text against the local server: node tests/detection.mjs
// Positives list values that must be masked; negatives list words that must survive.
import { readFileSync } from 'node:fs';

const { positive, negative } = JSON.parse(readFileSync(new URL('./detection-corpus.json', import.meta.url)));
const scrub = async text => {
  const response = await fetch('http://127.0.0.1:8787/scrub', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
  if (!response.ok) throw Error('scrub failed: ' + response.status);
  return (await response.json()).text;
};
// A value counts as masked only if no part of it survives as a whole word.
const survives = (output, value) => value.split(/[\s-]+/).filter(Boolean)
  .some(part => new RegExp('(^|[^\\p{L}\\p{N}])' + part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}\\p{N}])', 'iu').test(output));

let values = 0, missed = [], kept = 0, removed = [], cleanTexts = 0;
for (const [text, sensitive] of positive) {
  const output = await scrub(text);
  for (const value of sensitive) {
    values++;
    if (survives(output, value)) missed.push(value + ' in ' + JSON.stringify(output));
  }
}
for (const [text, words] of negative) {
  const output = await scrub(text);
  if (output === text) cleanTexts++;
  for (const word of words) {
    kept++;
    if (!survives(output, word)) removed.push(word + ' in ' + JSON.stringify(output));
  }
}
console.log('recall ' + (values - missed.length) + '/' + values);
for (const miss of missed) console.log('  missed ' + miss);
console.log('negatives unchanged ' + cleanTexts + '/' + negative.length + ', words kept ' + (kept - removed.length) + '/' + kept);
for (const item of removed) console.log('  masked ' + item);
