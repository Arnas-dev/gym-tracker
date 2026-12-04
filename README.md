# Gym Log

A small workout log for the phone. The home screen shows the next day of the rotation. In a workout one exercise is open at a time, with one line per set: last time's numbers, kg, reps, reps left and a check. Each set starts from last time's numbers, so an unchanged set is one tap on the check, which starts the rest timer and moves on. Every exercise has a history list, and the log exports to CSV or JSON.

- Works offline: everything is saved on the phone as you type.
- Syncs to a JSON file in a **separate private repo** through the GitHub API when there is signal. This repo holds only the app code, never workout data.
- The plan (days, exercises, sets, rep ranges) is read from the data file; the copy in `core.js` is the fallback.
- The kg heading of an exercise says what its weight means: total, per side (the plates on one side of a bar) or per hand (one dumbbell). Tap it to change it for that exercise from then on; every logged exercise keeps the meaning it was logged with (`load` in the data file, also a `weight_is` column in the CSV).
- **+ Add exercise** at the end of a workout adds one from the plan or the log, or a new one by name. It stays in that workout only unless "Keep in Day X from now on" is switched on, which adds it to that day in the plan. An exercise added this way can be removed again in the app.
- A plan change made in the app is stamped with the time and the newest plan wins a sync, so when you edit the plan in the data file by hand, set `plan.updatedAt` to a newer time (milliseconds) or sync the phone first.
- Rest after a set is 2:30 for the first two exercises of a day and 1:15 for the rest; an exercise in the plan can set its own with `"rest": <seconds>`. The timer can be switched off in Settings.

## Set up on an iPhone
1. Open the GitHub Pages address in Safari, Share → **Add to Home Screen**, and open it from the Home Screen.
2. Make a fine-grained token: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate. Repository access: only the data repo. Permissions: **Contents: Read and write**, nothing else.
3. In the app: Settings → check owner and repo, paste the token, **Save and sync**. **Test connection** shows the exact error if something is off.

The Home Screen app has its own storage, separate from Safari, so enter the token there.

## Files
- `index.html`, `styles.css`, `app.js`: the app.
- `core.js`: pure logic (merge, rotation, hints, CSV), tested with `npm test` (Node 20+).
- `sw.js`: offline copy of the app.
