# House Reservation Scheduler

A tiny web app for letting friends reserve the guest rooms. One file, one dependency (for email), all data in `house.db`.

## Put it on the internet (Fly.io, about $2–3/month)

One-time setup, ~10 minutes. Fly gives you HTTPS, a web address, and a disk for the data file with daily snapshots.

1. Install the Fly CLI and sign up (needs a credit card):

       brew install flyctl
       fly auth signup        # or: fly auth login

2. From this folder, create the app (pick a name; it becomes `https://<name>.fly.dev`). Say **yes** to
   copying the existing configuration and **no** to databases/Redis:

       fly launch --no-deploy

3. Set the admin password (12+ characters; a password manager is a good place to generate and keep it):

       fly secrets set ADMIN_PASSWORD='…'

4. Deploy. Keep it to **one** machine — the data file lives on a single disk:

       fly deploy --ha=false

   If it fails saying there's no volume named `house_data`, create it once and deploy again:

       fly volumes create house_data --region ewr --size 1
       fly deploy --ha=false

5. Open `https://<name>.fly.dev/admin`, log in, and bookmark it for your parents.

To ship a change later, run `fly deploy` again; the data is kept. The house time zone defaults to Mountain time;
to change it, edit `TZ` in `fly.toml` (it decides when "today" starts). The app sleeps when nobody is using it, so the
first visit after a quiet spell takes a second or two.

## Email

The app can email your parents when a guest books or cancels. It sends from a Gmail account:

1. On that Google account, turn on 2-Step Verification, then create an app password at
   https://myaccount.google.com/apppasswords (it's 16 letters).
2. Give both to the server:

       fly secrets set GMAIL_USER='house.account@gmail.com' GMAIL_APP_PASSWORD='abcdabcdabcdabcd'

   (Locally, add `GMAIL_USER=… GMAIL_APP_PASSWORD=…` in front of `node server.js`.)
3. On the admin page, enter the addresses to notify under **Email notifications**, save, and click
   **Send a test email**.

## Run it on your own computer

Needs Node.js 26 (what it's tested on; 22.13+ works but logs a harmless SQLite warning).

    npm install
    ADMIN_PASSWORD='pick-a-long-one' node server.js

Then open http://localhost:3000/admin. Optional: `PORT=8080`, `DB_PATH=/path/to/house.db`.

## Using it (for the admins)

- **Add a guest**: type their name, then copy their personal link and text it to them. That link is their
  key — no account or password needed. If a link leaks, click "Turn off link" and give them a new one.
- **Suggest dates**: pick a guest (new or existing), optionally a room, and up to three date ranges. They
  appear at the top of that guest's usual link; the guest picks one, can add a note, and the rest clear.
- **Calendar**: the next 12 months on one page. Tick the rooms you care about; nights when any of them is
  taken are blacked out, so the white nights are when they're all free. Click a month name to zoom in
  on it with the months either side.
- **When we're home**: add the dates you'll be at the house. Guests see this on the calendar; it does not
  block bookings.
- **Close a room**: close one room (or the whole house) for a range of dates, with an optional reason like
  "Being renovated". Nobody can book it then; guests see it as taken and can read the reason.
- **Reservations**: guests reserve one room (Guest 1, Guest 2 or the Den) or the whole house. The app refuses overlapping
  bookings automatically. You can delete any reservation; guests can cancel only their own.
- Dates are nights: "Arrive Jun 1, Leave Jun 3" is two nights, and someone else can arrive Jun 3.

Room names are at the top of `server.js` (`ROOMS`) — edit the labels, not the keys.

## Backup

On Fly, the disk is snapshotted daily (kept 5 days); see `fly volumes snapshots list`. For your own copy:

    fly ssh sftp get /data/house.db house-backup.db

Locally, just copy `house.db` (with the server stopped).

## Test

    npm test
