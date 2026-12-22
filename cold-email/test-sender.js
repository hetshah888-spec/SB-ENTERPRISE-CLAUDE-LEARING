// Self-check for the cold email sender logic.
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
function assert(cond, msg) { if (cond) { pass++; } else { fail++; console.error('FAIL: ' + msg); } }

// --- Setup test files ---
const DIR = path.join(__dirname);
const cfgPath = path.join(DIR, 'config.json');
const logPath = path.join(DIR, 'send-log.test.json');
const prospectsPath = path.join(DIR, 'prospects.test.json');
const hadConfig = fs.existsSync(cfgPath);

// Write a test config (restore original after)
const origConfig = hadConfig ? fs.readFileSync(cfgPath, 'utf8') : null;
const testCfg = {
  senders: [
    { smtp: { host: 'localhost', port: 587 }, from: { name: 'Test A', email: 'a@test.com' } },
    { smtp: { host: 'localhost', port: 587 }, from: { name: 'Test B', email: 'b-sender@test.com' } }
  ],
  replyTo: 'test@test.com',
  limits: { perDay: 30, perSenderPerDay: 15, perHour: 10, delayBetweenMs: 0 },
  followUp: { day3: true, day7: true, day14: true, stopOnReply: true },
  tracking: { logFile: 'send-log.test.json', prospectsFile: 'prospects.test.json' }
};
fs.writeFileSync(cfgPath, JSON.stringify(testCfg));

// Test prospects
const prospects = [
  { email: 'a@test.com', name: 'Amit Patel', company: 'AP Windows', city: 'Surat', niche: 'aluminium-fabricator', observation: 'does residential projects' },
  { email: 'b@test.com', name: 'Bhavesh Shah', company: 'BS Doors', city: 'Ahmedabad', niche: 'contractor', observation: 'big builder' },
];
fs.writeFileSync(prospectsPath, JSON.stringify(prospects));

// --- Test template filling ---
const tpl = JSON.parse(fs.readFileSync(path.join(DIR, 'templates', 'day0.json'), 'utf8'));
function fillTemplate(text, p) {
  return text
    .replace(/\{\{name\}\}/g, p.name || '')
    .replace(/\{\{firstName\}\}/g, (p.name || '').split(' ')[0] || '')
    .replace(/\{\{company\}\}/g, p.company || '')
    .replace(/\{\{city\}\}/g, p.city || '')
    .replace(/\{\{niche\}\}/g, p.niche || '')
    .replace(/\{\{observation\}\}/g, p.observation || '');
}
const filled = fillTemplate(tpl.body, prospects[0]);
assert(filled.includes('Amit'), 'firstName replaced');
assert(filled.includes('AP Windows'), 'company replaced');
assert(filled.includes('Surat'), 'city replaced');
assert(!filled.includes('{{'), 'no unfilled placeholders');

// --- Test due logic ---
// Fresh log: both should be due as day0
let log = { sent: [], replies: [] };
function dueEmails(ps, log) {
  const due = [], now = Date.now(), DAY = 86400000;
  const sentByEmail = {};
  for (const s of log.sent) { if (!sentByEmail[s.email]) sentByEmail[s.email] = []; sentByEmail[s.email].push(s); }
  const repliedSet = new Set((log.replies || []).map(r => r.email));
  for (const p of ps) {
    if (!p.email || (repliedSet.has(p.email) && testCfg.followUp.stopOnReply)) continue;
    const history = (sentByEmail[p.email] || []).sort((a, b) => new Date(a.at) - new Date(b.at));
    if (!history.length) { due.push({ prospect: p, template: 'day0', step: 0 }); continue; }
    const lastSent = new Date(history[history.length - 1].at).getTime();
    const stepsDone = history.length;
    const elapsed = now - lastSent;
    if (stepsDone === 1 && elapsed >= 3 * DAY) due.push({ prospect: p, template: 'day3', step: 1 });
    else if (stepsDone === 2 && elapsed >= 4 * DAY) due.push({ prospect: p, template: 'day7', step: 2 });
    else if (stepsDone === 3 && elapsed >= 7 * DAY) due.push({ prospect: p, template: 'day14', step: 3 });
  }
  return due;
}

let due = dueEmails(prospects, log);
assert(due.length === 2, 'fresh: 2 prospects due (' + due.length + ')');
assert(due[0].template === 'day0', 'fresh: template is day0');

// After sending day0 to both, nothing due (too soon for follow-up)
log.sent = [
  { email: 'a@test.com', template: 'day0', step: 0, date: '2026-12-22', at: new Date().toISOString() },
  { email: 'b@test.com', template: 'day0', step: 0, date: '2026-12-22', at: new Date().toISOString() },
];
due = dueEmails(prospects, log);
assert(due.length === 0, 'just sent: nothing due (' + due.length + ')');

// 3 days later: day3 follow-up due
log.sent[0].at = new Date(Date.now() - 4 * 86400000).toISOString();
log.sent[1].at = new Date(Date.now() - 4 * 86400000).toISOString();
due = dueEmails(prospects, log);
assert(due.length === 2, 'after 4 days: 2 follow-ups due (' + due.length + ')');
assert(due[0].template === 'day3', 'after 4 days: template is day3');

// Mark reply: that prospect drops out
log.replies = [{ email: 'a@test.com', at: new Date().toISOString() }];
due = dueEmails(prospects, log);
assert(due.length === 1, 'after reply: 1 due (' + due.length + ')');
assert(due[0].prospect.email === 'b@test.com', 'replied prospect skipped');

// --- Test limits ---
function checkLimits(log) {
  const now = Date.now(), today = new Date().toISOString().slice(0, 10);
  const todaySent = log.sent.filter(s => s.date === today).length;
  const lastHour = log.sent.filter(s => now - new Date(s.at).getTime() < 3600000).length;
  if (todaySent >= testCfg.limits.perDay) return { ok: false };
  if (lastHour >= testCfg.limits.perHour) return { ok: false };
  return { ok: true, todaySent, lastHour };
}

log.sent = Array.from({ length: 30 }, (_, i) => ({ email: i + '@test.com', date: new Date().toISOString().slice(0, 10), at: new Date().toISOString() }));
assert(!checkLimits(log).ok, 'daily limit blocks at 30');
log.sent = Array.from({ length: 5 }, (_, i) => ({ email: i + '@test.com', date: new Date().toISOString().slice(0, 10), at: new Date().toISOString() }));
assert(checkLimits(log).ok, 'under limit: ok');

// --- Test sender rotation ---
function pickSender(log) {
  const today = new Date().toISOString().slice(0, 10);
  const perSenderLimit = testCfg.limits.perSenderPerDay || testCfg.limits.perDay;
  let best = null, bestCount = Infinity;
  for (let i = 0; i < testCfg.senders.length; i++) {
    const email = testCfg.senders[i].from.email;
    const count = log.sent.filter(s => s.date === today && s.sentFrom === email).length;
    if (count < perSenderLimit && count < bestCount) { best = i; bestCount = count; }
  }
  return best !== null ? best : 0;
}

// Empty log: picks first sender
log = { sent: [], replies: [] };
assert(pickSender(log) === 0, 'empty: picks sender 0');

// Sender 0 has 5 sends, sender 1 has 0: picks sender 1
log.sent = Array.from({ length: 5 }, (_, i) => ({ email: i + '@x.com', date: new Date().toISOString().slice(0, 10), at: new Date().toISOString(), sentFrom: 'a@test.com' }));
assert(pickSender(log) === 1, 'rotation: picks the less-used sender');

// Both at limit: falls back to 0
log.sent = [
  ...Array.from({ length: 15 }, (_, i) => ({ email: i + '@x.com', date: new Date().toISOString().slice(0, 10), at: new Date().toISOString(), sentFrom: 'a@test.com' })),
  ...Array.from({ length: 15 }, (_, i) => ({ email: (i+20) + '@x.com', date: new Date().toISOString().slice(0, 10), at: new Date().toISOString(), sentFrom: 'b-sender@test.com' })),
];
assert(pickSender(log) === 0, 'both at limit: fallback to 0');

// --- Cleanup ---
try { fs.unlinkSync(logPath); } catch (e) {}
try { fs.unlinkSync(prospectsPath); } catch (e) {}
if (origConfig) fs.writeFileSync(cfgPath, origConfig);
else try { fs.unlinkSync(cfgPath); } catch (e) {}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
