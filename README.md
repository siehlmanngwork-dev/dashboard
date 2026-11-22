# Journal

A static journal site with no build step. Every day gets its own memory page, a
pinboard where you can pin:

- **Text** notes, which you can edit later
- **Photos**, several at once, with captions. Click a photo to view it full size.
- **Voice messages** recorded in the browser, up to 3 minutes each
- **Links**, with an optional note

The start page is a month calendar. Days with memories show the first photo as a
cover, the day's title and the number of pinned items. Use **Today** to jump to
today's page, and the `‹ ›` buttons or the arrow keys to move between days.

Login uses the same Firebase email + password setup as the old dashboard, in the
same Firebase project (`dashboard-siehlmann`). Existing accounts keep working.

## Swapping it in for the old dashboard

The files replace the old dashboard files one for one:

| Old dashboard        | Journal              |
|----------------------|----------------------|
| `index.html`         | `index.html`         |
| `app.js`             | `app.js`             |
| `style.css`          | `style.css`          |
| `firebase-config.js` | `firebase-config.js` (same values) |
| `README.md`          | `README.md`          |
| `firestore.rules`    | do **not** publish it (see below) |

1. In the `dashboard` repo on github.com: **Add file -> Upload files**, drop in
   `index.html`, `app.js`, `style.css`, `firebase-config.js` and `README.md`, then commit.
   They overwrite the old files. The old version stays in the git history.
2. GitHub Pages republishes automatically within a minute or two at
   `https://siehlmanngwork-dev.github.io/dashboard/`.
3. Nothing to change in Firebase: `siehlmanngwork-dev.github.io` is already an
   authorized domain, and email/password sign-in is already enabled.

## Firestore rules

Data is stored per user under
`users/{uid}/journalDays/{YYYY-MM-DD}/items/{itemId}`.

The rules that are currently published come from the lifeos-family project
(`Life-Fam-Plan-App/firestore.rules`). They already contain this block, which
lets each user read and write only their own subcollections:

```
match /users/{userId}/{subcollection}/{document=**} {
  allow read, write: if isSelf(userId);
}
```

So the journal works without any rule changes. **Do not paste the old
dashboard's `firestore.rules` into the Firebase console.** That would replace
the lifeos-family rules and break that app. If you ever change the lifeos-family
rules, keep that block.

## Where photos and voice messages are stored

Everything is stored in Firestore. No Firebase Storage is used, so the project stays on the free
Spark plan. The trade-off is Firestore's 1 MiB limit per item:

- Photos are resized and compressed in the browser (up to 1600 px, about 600 KB at most).
  Your original files are not uploaded.
- Voice messages are recorded at a low bitrate and stop at 3 minutes or at the size
  limit, whichever comes first.

On the free plan, Firestore includes 1 GiB of storage, which is roughly 2,000 photos.

## Local testing

ES modules need a web server (double-clicking `index.html` will not work):

```
python -m http.server 8000
```

Then open <http://localhost:8000>. `localhost` is authorized by default.
Recording voice messages needs `localhost` or HTTPS. GitHub Pages is HTTPS.
