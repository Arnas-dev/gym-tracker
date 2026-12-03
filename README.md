# Gym Log

A small workout log for the phone. Pick the day, log weight, reps and reps left per set, see last time's numbers and a progression hint, export to CSV or JSON.

- Works offline: everything is saved on the phone as you type.
- Syncs to a JSON file in a **separate private repo** through the GitHub API when there is signal. This repo holds only the app code, never workout data.
- The plan (days, exercises, sets, rep ranges) is read from the data file; the copy in `core.js` is the fallback.

## Set up on an iPhone
1. Open the GitHub Pages address in Safari, Share → **Add to Home Screen**, and open it from the Home Screen.
2. Make a fine-grained token: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate. Repository access: only the data repo. Permissions: **Contents: Read and write**, nothing else.
3. In the app: Settings → check owner and repo, paste the token, **Save and sync**. **Test connection** shows the exact error if something is off.

The Home Screen app has its own storage, separate from Safari, so enter the token there.

## Files
- `index.html`, `styles.css`, `app.js`: the app.
- `core.js`: pure logic (merge, rotation, hints, CSV), tested with `npm test` (Node 20+).
- `sw.js`: offline copy of the app.
