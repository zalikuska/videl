# Videl

Chrome extension for YouTube and Shorts that shows which Google users from the extension have already watched a video.

## What it does

- Detects `youtube.com/watch?v=...` pages and `youtube.com/shorts/...` pages.
- Requires Google sign-in during onboarding and in the popup.
- Records watch events on the backend using a Google OAuth access token.
- Shows the first viewer avatar, `+N` more viewers, and a раскрываемый list of everyone who watched.

## Local setup

1. Install Node.js 18+.
2. Start the API server:

```bash
npm run server
```

3. Create a Google OAuth client for the extension and replace the placeholder in [`extension/manifest.json`](/Users/zalikus/Codex/Videl/extension/manifest.json).
4. Open Chrome and load [`extension/`](/Users/zalikus/Codex/Videl/extension) as an unpacked extension.
5. Complete the Google sign-in flow on the onboarding page.
6. Visit YouTube or Shorts.

## Important Google OAuth note

The manifest currently contains a placeholder:

```json
"client_id": "YOUR_GOOGLE_OAUTH_CLIENT_ID.apps.googleusercontent.com"
```

Replace it with a real OAuth client configured for the extension before testing login.

## Storage model

- Chrome stores the signed-in Google profile locally in `chrome.storage.local`.
- The server stores per-video viewer lists in `data/views.json`.
- Each viewer record is keyed by Google user id and includes name and avatar URL.

## UI behavior

- The panel shows the first person who watched the video with their avatar.
- `+N` indicates how many additional extension users watched it.
- The list can be expanded or collapsed.

## Notes

This feature is privacy-sensitive because it exposes viewer identity. For a public release, you should add:

- explicit opt-in consent,
- a privacy policy,
- rate limiting and abuse protection,
- backend verification hardening,
- moderation and spam controls.
