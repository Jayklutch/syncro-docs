#!/usr/bin/env node
// Create or reset a staff account from the command line.
// Usage: node scripts/create-user.js <email> "<Full Name>" [--admin]
// You'll be prompted for a password (min 10 characters).
require('dotenv').config({ quiet: true });
const readline = require('readline');
const { db } = require('../server/db');
const { hashPassword } = require('../server/auth');

const [email, name] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const admin = process.argv.includes('--admin');
if (!email || !name) {
  console.error('Usage: node scripts/create-user.js <email> "<Full Name>" [--admin]');
  process.exit(1);
}

function askHidden(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(q)) rl.output.write(s); };
    rl.question(q, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

(async () => {
  const pw = process.env.NEW_USER_PASSWORD || await askHidden('Password (min 10 chars): ');
  if (pw.length < 10) { console.error('Password must be at least 10 characters'); process.exit(1); }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) {
    db.prepare('UPDATE users SET name = ?, password_hash = ?, active = 1, role = ? WHERE id = ?')
      .run(name, hashPassword(pw), admin ? 'admin' : 'staff', existing.id);
    console.log(`Updated ${email}${admin ? ' (admin)' : ''}`);
  } else {
    db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(email.toLowerCase(), name, hashPassword(pw), admin ? 'admin' : 'staff');
    console.log(`Created ${email}${admin ? ' (admin)' : ''}`);
  }
})();
