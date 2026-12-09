# Syncro Docs

A staff-only document library for Syncro. Upload PDFs, photos and other files, sort them into folders, tag them, and view and mark them up from a phone or a desktop.

## Features

- **Library**: folders and subfolders, uploading several files at once (with drag-and-drop on desktop), rename, move, delete, and search by file name or tag.
- **Tags**: add tags to any file, then tap a tag chip to filter. Tags you've used before are suggested as you type.
- **Viewer**:
  - Renders PDFs with pdf.js, loading only the parts of the file it needs, so large plan sets open quickly on mobile data.
  - Shows JPG, PNG and WebP images and lets you mark them up too.
  - Other file types can be downloaded.
- **Markup tools**:
  - Pen and highlighter.
  - Line, arrow, box, ellipse and revision cloud.
  - Text notes.
  - Stamps for security and electrical devices (CAM, RDR, PIR, GPO, DB and others) and status stamps (DONE, FIX, RFI, AS-BUILT).
  - Select a markup to move it, recolour it or delete it, and see who added it. Undo is available.
- **Comments**: pin a comment to a spot on the drawing. Comments support threaded replies and can be resolved or reopened. Files with open comments show a badge in the library.
- **Export to PDF with markups**: for as-builts and commissioning packs.
  - Every markup is drawn permanently into a copy of the PDF, or into a PDF made from a JPG/PNG photo. The result looks the same on any PDF reader and can't be edited by accident.
  - Optional extras: a footer on each page showing who exported it and when, and the comment pins plus a comments page at the end.
  - You can download the copy, or save it back into the same folder (for example tagged `as-built`). The original file is never changed.
  - Rotated and cropped PDF pages are handled.
- **Mobile**: pinch to zoom and pan in every tool, the toolbar is sized for thumbs, and dialogs open as bottom sheets. You can add the app to the home screen.
- **Non-destructive**: markups are saved separately from the file, so the original PDF never changes.

## How it's built

| Part | Choice |
|---|---|
| Server | Node.js 20+ and Express, in one process |
| Database | SQLite (one file, at `DATA_DIR/syncro-docs.db`), which holds users, folders, tags, markups and comments |
| Files | Private S3 bucket with server-side encryption. Files are streamed through the app, so the bucket needs no CORS rules or public access |
| Sign-in | Email and password (bcrypt), with an HttpOnly session cookie. Sign-in attempts are rate-limited |
| Front end | Plain JavaScript modules with no build step. pdf.js is served from `node_modules` |

```
server/   index.js (API), db.js (schema), auth.js, storage.js (S3 + local drivers), export.js (flattened PDF)
public/   index.html, css/app.css, js/ (app, viewer, stamps, tags, ui, api, icons)
scripts/  create-user.js, backup-db.js
deploy/   nginx.conf, syncro-docs.service, iam-policy.json
```

## Try it locally

```bash
npm install
cp .env.example .env
# in .env set: STORAGE=local, COOKIE_SECURE=false, DATA_DIR=./data
node scripts/create-user.js you@syncro.co.nz "Your Name" --admin
npm start            # http://127.0.0.1:3000
```

## Deploy to AWS (EC2 + S3)

These steps assume Amazon Linux 2023 or Ubuntu, and the subdomain `docs.syncro.co.nz`. You can run it on the same instance as SparkGap or on a small instance of its own; a t3.small is plenty.

**1. Create the S3 bucket** (ap-southeast-2):
- Leave **Block all public access** on.
- Turn on default encryption (SSE-S3).
- Turn on versioning, so a deleted or overwritten file can be recovered. Optionally add a lifecycle rule to expire non-current versions after 90 days.

**2. Create an IAM role for the instance.**
- Attach the policy in `deploy/iam-policy.json`, changing the bucket name if yours is different.
- Attach the role to the EC2 instance (Actions → Security → Modify IAM role).
- With the role attached, you don't need any access keys on the server.

**3. Install the app:**
```bash
sudo useradd --system --home /opt/syncro-docs syncrodocs
sudo mkdir -p /opt/syncro-docs /var/lib/syncro-docs
sudo chown syncrodocs: /var/lib/syncro-docs
# copy the project into /opt/syncro-docs (git clone or scp), then:
cd /opt/syncro-docs
sudo npm install --omit=dev
sudo cp .env.example .env && sudo nano .env      # set S3_BUCKET, DATA_DIR=/var/lib/syncro-docs
sudo -u syncrodocs node scripts/create-user.js viktor@syncro.co.nz "Viktor" --admin
```

**4. Run it as a service:**
```bash
sudo cp deploy/syncro-docs.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now syncro-docs
sudo journalctl -u syncro-docs -f      # check it started
```

**5. Set up nginx and HTTPS:**
- Add a DNS A record for `docs.syncro.co.nz` pointing at the instance.
- Then run:
```bash
sudo cp deploy/nginx.conf /etc/nginx/conf.d/syncro-docs.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d docs.syncro.co.nz
```
- The security group only needs ports 80 and 443 open.

**6. Set up nightly database backups.** The database goes to the same bucket under `backups/`:
```bash
sudo crontab -u syncrodocs -e
15 2 * * * cd /opt/syncro-docs && /usr/bin/node scripts/backup-db.js >> /var/lib/syncro-docs/backup.log 2>&1
```

## Day-to-day

- **Add staff**: sign in as an admin and open the account menu → *Manage staff*. You can add people, reset passwords, disable accounts and make someone an admin.
- **Permissions**:
  - Every staff member can view, upload, tag, mark up and comment.
  - Only the person who uploaded a file, or an admin, can delete it.
  - Disabling an account signs that person out straight away.
- **Change the stamps**: edit `public/js/stamps.js`. Each stamp has a label, a shape and a colour. Stamps already placed keep working as long as their `id` stays in the list.
- **Export limits**: exports use the standard PDF fonts, so characters outside Western European languages, such as emoji, show as `?` in text notes. The ✓ and ✗ on status stamps are drawn as shapes, so they export correctly. Encrypted PDFs may not export.
- **Update the app**: copy the new code into place, run `npm install --omit=dev`, then `sudo systemctl restart syncro-docs`. Any database changes are applied automatically when the app starts.

## Ideas for later

- Live updates when someone else is marking up the same file. At the moment, use *Reload markups & comments* from the ⋯ menu.
- Thumbnails in the library, and text search inside PDFs.
- Linking folders to SparkGap jobs, or signing in with SparkGap accounts.
