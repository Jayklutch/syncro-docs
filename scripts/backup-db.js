#!/usr/bin/env node
// Takes a consistent snapshot of the SQLite database and uploads it to S3.
// Run nightly from cron:  15 2 * * *  cd /opt/syncro-docs && /usr/bin/node scripts/backup-db.js
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const os = require('os');
const { db } = require('../server/db');

(async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmp = path.join(os.tmpdir(), `syncro-docs-${stamp}.db`);
  await db.backup(tmp);

  if ((process.env.STORAGE || 's3') === 'local' || !process.env.S3_BUCKET) {
    const dest = path.join(path.dirname(db.name), 'backups');
    fs.mkdirSync(dest, { recursive: true });
    fs.renameSync(tmp, path.join(dest, path.basename(tmp)));
    console.log(`Backup saved to ${dest}`);
    return;
  }
  const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-2' });
  await client.send(new PutObjectCommand({
    Bucket: process.env.S3_BUCKET,
    Key: `backups/${path.basename(tmp)}`,
    Body: fs.readFileSync(tmp),
    ServerSideEncryption: 'AES256',
  }));
  fs.rmSync(tmp);
  console.log(`Backup uploaded to s3://${process.env.S3_BUCKET}/backups/${path.basename(tmp)}`);
})().catch((e) => { console.error(e); process.exit(1); });
