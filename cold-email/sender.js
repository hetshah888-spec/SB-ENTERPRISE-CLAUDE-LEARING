#!/usr/bin/env node
// SB Enterprise cold email sender.
// Usage: node sender.js [--dry-run] [--status] [--follow-up]
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

const CFG_FILE = path.join(__dirname, 'config.json');
const TEMPLATES_DIR = path.join(__dirname, 'templates');

if (!fs.existsSync(CFG_FILE)) {
  console.error('No config.json found. Copy config.example.json to config.json and fill in your SMTP details.');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
// Support old single-sender config and new multi-sender config
if (!cfg.senders && cfg.smtp) cfg.senders = [{ smtp: cfg.smtp, from: cfg.from }];
const LOG_FILE = path.join(__dirname, cfg.tracking.logFile || 'send-log.json');
const PROSPECTS_FILE = path.join(__dirname, cfg.tracking.prospectsFile || 'prospects.json');

// --- State ---
function loadLog() { try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch (e) { return { sent: [], replies: [] }; } }
function saveLog(log) { const tmp = LOG_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(log, null, 2)); fs.renameSync(tmp, LOG_FILE); }
function loadProspects() {
  if (!fs.existsSync(PROSPECTS_FILE)) { console.error('No prospects.json found. Copy prospects.example.json and add your real prospects.'); process.exit(1); }
  return JSON.parse(fs.readFileSync(PROSPECTS_FILE, 'utf8'));
}

// --- Templates ---
function loadTemplate(name) {
  const file = path.join(TEMPLATES_DIR, name + '.json');
  if (!fs.existsSync(file)) { console.error('Template not found: ' + name); process.exit(1); }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fillTemplate(text, prospect) {
  return text
    .replace(/\{\{name\}\}/g, prospect.name || '')
    .replace(/\{\{firstName\}\}/g, (prospect.name || '').split(' ')[0] || '')
    .replace(/\{\{company\}\}/g, prospect.company || '')
    .replace(/\{\{city\}\}/g, prospect.city || '')
    .replace(/\{\{niche\}\}/g, nicheLabel(prospect.niche) || '')
    .replace(/\{\{observation\}\}/g, prospect.observation || '');
}

function nicheLabel(niche) {
  const map = {
    'aluminium-fabricator': 'aluminium window fabrication',
    'upvc-fabricator': 'UPVC window fabrication',
    'contractor': 'construction projects',
    'architect': 'architectural projects',
    'builder': 'building projects',
    'distributor': 'hardware distribution',
    'dealer': 'hardware retail'
  };
  return map[niche] || niche || '';
}

// --- Send limits ---
function checkLimits(log) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const todaySent = log.sent.filter(s => s.date === today).length;
  const lastHour = log.sent.filter(s => now - new Date(s.at).getTime() < 3600000).length;

  if (todaySent >= cfg.limits.perDay) return { ok: false, reason: 'Daily limit reached (' + cfg.limits.perDay + ')' };
  if (lastHour >= cfg.limits.perHour) return { ok: false, reason: 'Hourly limit reached (' + cfg.limits.perHour + ')' };
  return { ok: true, todaySent, lastHour };
}

// Pick the sender with fewest sends today (round-robin by volume)
function pickSender(log) {
  const today = new Date().toISOString().slice(0, 10);
  const perSenderLimit = cfg.limits.perSenderPerDay || cfg.limits.perDay;
  let best = null, bestCount = Infinity;
  for (let i = 0; i < cfg.senders.length; i++) {
    const email = cfg.senders[i].from.email;
    const count = log.sent.filter(s => s.date === today && s.sentFrom === email).length;
    if (count < perSenderLimit && count < bestCount) { best = i; bestCount = count; }
  }
  return best !== null ? best : 0;
}

// --- Which emails are due ---
function dueEmails(prospects, log) {
  const due = [];
  const now = Date.now();
  const DAY = 86400000;
  const sentByEmail = {};
  for (const s of log.sent) {
    if (!sentByEmail[s.email]) sentByEmail[s.email] = [];
    sentByEmail[s.email].push(s);
  }
  const repliedSet = new Set((log.replies || []).map(r => r.email));

  for (const p of prospects) {
    if (!p.email) continue;
    if (repliedSet.has(p.email) && cfg.followUp.stopOnReply) continue;

    const history = (sentByEmail[p.email] || []).sort((a, b) => new Date(a.at) - new Date(b.at));
    if (!history.length) {
      due.push({ prospect: p, template: 'day0', step: 0 });
      continue;
    }

    const lastSent = new Date(history[history.length - 1].at).getTime();
    const stepsDone = history.length;
    const elapsed = now - lastSent;

    if (stepsDone === 1 && cfg.followUp.day3 && elapsed >= 3 * DAY)
      due.push({ prospect: p, template: 'day3', step: 1 });
    else if (stepsDone === 2 && cfg.followUp.day7 && elapsed >= 4 * DAY)
      due.push({ prospect: p, template: 'day7', step: 2 });
    else if (stepsDone === 3 && cfg.followUp.day14 && elapsed >= 7 * DAY)
      due.push({ prospect: p, template: 'day14', step: 3 });
  }
  return due;
}

// --- Status ---
function showStatus(prospects, log) {
  const repliedSet = new Set((log.replies || []).map(r => r.email));
  const sentByEmail = {};
  for (const s of log.sent) {
    if (!sentByEmail[s.email]) sentByEmail[s.email] = [];
    sentByEmail[s.email].push(s);
  }

  let fresh = 0, followUp = 0, replied = 0, done = 0;
  for (const p of prospects) {
    if (repliedSet.has(p.email)) { replied++; continue; }
    const h = sentByEmail[p.email] || [];
    if (!h.length) { fresh++; continue; }
    if (h.length >= 4) { done++; continue; }
    followUp++;
  }

  const today = new Date().toISOString().slice(0, 10);
  const todaySent = log.sent.filter(s => s.date === today).length;

  console.log('\n=== SB Enterprise Cold Email Status ===');
  console.log('Total prospects: ' + prospects.length);
  console.log('  Fresh (not contacted):  ' + fresh);
  console.log('  Follow-up due:          ' + followUp);
  console.log('  Replied:                ' + replied);
  console.log('  Sequence complete:      ' + done);
  console.log('  Sent today:             ' + todaySent + '/' + cfg.limits.perDay);
  if (cfg.senders.length > 1) {
    const perLimit = cfg.limits.perSenderPerDay || cfg.limits.perDay;
    for (const s of cfg.senders) {
      const c = log.sent.filter(x => x.date === today && x.sentFrom === s.from.email).length;
      console.log('    ' + s.from.email + ': ' + c + '/' + perLimit);
    }
  }
  console.log('');

  const duelist = dueEmails(prospects, log);
  if (duelist.length) {
    console.log('Next up (' + Math.min(duelist.length, 10) + ' of ' + duelist.length + '):');
    for (const d of duelist.slice(0, 10))
      console.log('  ' + d.template.padEnd(6) + ' → ' + d.prospect.company + ' (' + d.prospect.email + ')');
  } else {
    console.log('Nothing due right now.');
  }
  console.log('');
}

// --- Mark reply (manual: node sender.js --reply email@example.com) ---
function markReply(email) {
  const log = loadLog();
  if (!log.replies) log.replies = [];
  if (log.replies.find(r => r.email === email)) { console.log('Already marked as replied: ' + email); return; }
  log.replies.push({ email, at: new Date().toISOString() });
  saveLog(log);
  console.log('Marked as replied: ' + email + ' — follow-ups stopped.');
}

// --- Send ---
async function sendBatch(dryRun) {
  const prospects = loadProspects();
  const log = loadLog();

  const due = dueEmails(prospects, log);
  if (!due.length) { console.log('Nothing to send. All prospects are either contacted, replied, or waiting for follow-up day.'); return; }

  const limits = checkLimits(log);
  if (!limits.ok) { console.log(limits.reason + '. Try again later.'); return; }

  // Connect all senders upfront
  const transporters = [];
  if (!dryRun) {
    for (const s of cfg.senders) {
      const t = nodemailer.createTransport(s.smtp);
      try { await t.verify(); console.log('SMTP connected: ' + s.from.email); transporters.push(t); }
      catch (e) { console.error('SMTP failed for ' + s.from.email + ': ' + e.message + ' — skipping'); }
    }
    if (!transporters.length) { console.error('No working SMTP connections.'); process.exit(1); }
  }

  const batch = due.slice(0, cfg.limits.perDay - limits.todaySent);
  console.log((dryRun ? '[DRY RUN] ' : '') + 'Sending ' + batch.length + ' emails...\n');

  for (let i = 0; i < batch.length; i++) {
    const { prospect, template: tplName, step } = batch[i];
    const tpl = loadTemplate(tplName);
    const subject = fillTemplate(tpl.subject, prospect);
    const body = fillTemplate(tpl.body, prospect);

    // Follow-ups come from the same sender as day0 for thread continuity
    const sentHistory = (log.sent || []).filter(s => s.email === prospect.email);
    let sIdx;
    if (step > 0 && sentHistory.length) {
      const origFrom = sentHistory[0].sentFrom;
      sIdx = cfg.senders.findIndex(s => s.from.email === origFrom);
      if (sIdx < 0) sIdx = pickSender(log);
    } else {
      sIdx = pickSender(log);
    }
    const sender = cfg.senders[sIdx];

    console.log((i + 1) + '. ' + tplName.padEnd(6) + ' → ' + prospect.company + ' <' + prospect.email + '>' + (cfg.senders.length > 1 ? '  [via ' + sender.from.email + ']' : ''));
    if (dryRun) {
      console.log('   Subject: ' + subject);
      console.log('   ' + body.split('\n')[0].slice(0, 80) + '...\n');
    } else {
      const transporter = transporters[Math.min(sIdx, transporters.length - 1)];
      try {
        await transporter.sendMail({
          from: '"' + sender.from.name + '" <' + sender.from.email + '>',
          to: prospect.email,
          replyTo: cfg.replyTo,
          subject,
          text: body,
        });

        log.sent.push({
          email: prospect.email,
          company: prospect.company,
          template: tplName,
          step,
          sentFrom: sender.from.email,
          date: new Date().toISOString().slice(0, 10),
          at: new Date().toISOString()
        });
        saveLog(log);
        console.log('   ✓ sent\n');
      } catch (e) {
        console.error('   ✗ failed: ' + e.message + '\n');
      }
    }

    // Rate limit delay between sends
    if (i < batch.length - 1) {
      const delay = cfg.limits.delayBetweenMs || 45000;
      if (!dryRun) await new Promise(r => setTimeout(r, delay));
    }

    // Re-check hourly limit
    if (!dryRun && i % 5 === 4) {
      const c = checkLimits(loadLog());
      if (!c.ok) { console.log('\n' + c.reason + '. Stopping for now.'); break; }
    }
  }

  console.log('\nDone. Run with --status to see the pipeline.');
}

// --- CLI ---
const args = process.argv.slice(2);

if (args.includes('--status')) {
  showStatus(loadProspects(), loadLog());
} else if (args.includes('--reply')) {
  const email = args[args.indexOf('--reply') + 1];
  if (!email) { console.error('Usage: node sender.js --reply email@example.com'); process.exit(1); }
  markReply(email);
} else {
  sendBatch(args.includes('--dry-run')).catch(e => { console.error(e); process.exit(1); });
}
