// File storage drivers. "s3" for production, "local" for development/testing.
// Both expose: put(key, filePath, mime), get(key, range) -> { stream, length, total, contentRange }, remove(key)
const fs = require('fs');
const path = require('path');

function parseRange(range, total) {
  // Supports a single "bytes=start-end" range. Returns null if absent/invalid.
  if (!range) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) return null;
  let start = m[1] === '' ? null : parseInt(m[1], 10);
  let end = m[2] === '' ? null : parseInt(m[2], 10);
  if (start === null && end === null) return null;
  if (start === null) { start = Math.max(0, total - end); end = total - 1; }
  if (end === null || end >= total) end = total - 1;
  if (start > end || start >= total) return 'unsatisfiable';
  return { start, end };
}

function localDriver(baseDir) {
  fs.mkdirSync(baseDir, { recursive: true });
  const full = (key) => {
    const p = path.resolve(baseDir, key);
    if (!p.startsWith(path.resolve(baseDir) + path.sep)) throw new Error('Bad storage key');
    return p;
  };
  return {
    name: 'local',
    async put(key, filePath) {
      const dest = full(key);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(filePath, dest);
    },
    async get(key, rangeHeader) {
      const p = full(key);
      const total = (await fs.promises.stat(p)).size;
      const r = parseRange(rangeHeader, total);
      if (r === 'unsatisfiable') return { unsatisfiable: true, total };
      if (r) {
        return {
          stream: fs.createReadStream(p, { start: r.start, end: r.end }),
          length: r.end - r.start + 1, total,
          contentRange: `bytes ${r.start}-${r.end}/${total}`,
        };
      }
      return { stream: fs.createReadStream(p), length: total, total };
    },
    async remove(key) {
      await fs.promises.rm(full(key), { force: true });
    },
  };
}

function s3Driver({ bucket, region, prefix }) {
  const { S3Client, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
  const { Upload } = require('@aws-sdk/lib-storage');
  // Credentials come from the EC2 instance role (recommended) or the standard AWS env vars.
  const client = new S3Client({ region });
  const k = (key) => (prefix ? `${prefix.replace(/\/+$/, '')}/${key}` : key);
  return {
    name: 's3',
    async put(key, filePath, mime) {
      const upload = new Upload({
        client,
        params: {
          Bucket: bucket, Key: k(key), Body: fs.createReadStream(filePath),
          ContentType: mime, ServerSideEncryption: 'AES256',
        },
      });
      await upload.done();
    },
    async get(key, rangeHeader) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: k(key), Range: rangeHeader || undefined }));
        const out = { stream: res.Body, length: res.ContentLength };
        if (res.ContentRange) {
          out.contentRange = res.ContentRange;
          out.total = parseInt(res.ContentRange.split('/')[1], 10);
        } else {
          out.total = res.ContentLength;
        }
        return out;
      } catch (err) {
        if (err.name === 'InvalidRange' || err.$metadata?.httpStatusCode === 416) return { unsatisfiable: true };
        throw err;
      }
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: k(key) }));
    },
  };
}

function createStorage(dataDir) {
  const kind = (process.env.STORAGE || 's3').toLowerCase();
  if (kind === 'local') return localDriver(path.join(dataDir, 'files'));
  if (!process.env.S3_BUCKET) throw new Error('S3_BUCKET must be set when STORAGE=s3 (or set STORAGE=local for testing)');
  return s3Driver({
    bucket: process.env.S3_BUCKET,
    region: process.env.AWS_REGION || 'ap-southeast-2',
    prefix: process.env.S3_PREFIX || 'documents',
  });
}

module.exports = { createStorage, parseRange };
