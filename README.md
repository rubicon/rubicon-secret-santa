# rubicon-secret-santa

A privacy-first Secret Santa web app for Cloudflare Workers. The drawing happens on the server and
each person is emailed only their own match, so the organizer can take part without seeing anyone
else's assignment, and drawing data is deleted automatically after a set period.

The source is open so anyone can read exactly what happens to their data, and run their own copy.
No ads, no affiliate links, no upsell.

> The project name is provisional.

## Status

Pre-alpha. Stage 1 of the design (the core) is built: the drawing, Private-mode emails, private
links with self-resend, organizer resend, and automatic deletion. The later stages in
`docs/superpowers/specs/2026-11-21-secret-santa-app-design.md` (section 17) are not built yet,
including the setup script. Until that script exists, deploying your own copy is a manual process,
described below.

## Run your own copy

These steps deploy the app to your own Cloudflare account. Stage 4 of the design will automate
them with a setup script; until then you do them by hand.

### Prerequisites

- A Cloudflare account on Workers Paid. The draw needs it: in the worst case, at the
  100-participant ceiling, it can use about 0.6 s of CPU (measured in Node during development),
  and the Workers Free plan allows 10 ms of CPU time per HTTP request
  ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)).
- A sending subdomain already onboarded to Cloudflare Email Sending, for example
  `mail.example.com`. Do not onboard an apex domain that carries other mail. The sender address
  (`santa@mail.example.com` in the template) must be on that subdomain.
- A hostname for the app, for example `santa.example.com`, on a zone in your account.
- A Cloudflare Access application for that hostname that covers only `/organizer*` and
  `/admin*`. Participants must never go through Access: the match page and every other public
  route stay outside it. Note its team domain and its application audience tag. You need both
  below. Only organizers sign in; the admin pages are a later stage, but the application should
  already cover the path.
- Node.js and npm, then `npm install` in this repository.

### Configure

Copy the template to the git-ignored local file and edit the copy. `wrangler.local.jsonc` is
listed in `.gitignore`, so your real values never reach the repository.

```sh
cp wrangler.template.jsonc wrangler.local.jsonc
```

In `wrangler.local.jsonc`, replace the placeholders:

| Setting | What it is |
| --- | --- |
| `vars.APP_NAME` | Display name of the app. |
| `vars.APP_ORIGIN` | Your app's origin: `https://` plus the hostname, with no path or query. |
| `vars.SENDER` | The sender address on your onboarded sending subdomain. |
| `send_email[0].allowed_sender_addresses` | The same address as `SENDER`. This restricts the email binding to that sender. |
| `vars.ORGANIZERS` | Comma-separated emails allowed to sign in as organizers. |
| `vars.ADMINS` | Comma-separated emails with admin rights. Every admin must also be in `ORGANIZERS`. |
| `vars.ACCESS_TEAM_DOMAIN` | Your Access team domain as a bare hostname, such as `example.cloudflareaccess.com`. |
| `vars.ACCESS_AUD` | The application audience tag of your Access application. Must not be empty. |

The template sets `workers_dev` and `preview_urls` to `false`. Leave both that way.

Because `workers_dev` is `false`, the Worker needs a route to be reachable at all, and the
template has none. Add one for your hostname to `wrangler.local.jsonc`:

```jsonc
"routes": [{ "pattern": "santa.example.com", "custom_domain": true }]
```

The pattern must be the same hostname as `APP_ORIGIN`.

### Set the secret

The only secret is `CSRF_SECRET`, the key for the organizer form tokens. Use a long random value.
The value in `.dev.vars.example` is a placeholder; do not reuse it.

```sh
npx wrangler secret put CSRF_SECRET -c wrangler.local.jsonc
```

If the Worker does not exist yet, Wrangler asks whether to create it before storing the secret.
Answer yes.

### Deploy

```sh
npx wrangler deploy -c wrangler.local.jsonc
```

### Check the deployment

The design lists these live checks (section 16). Run them with addresses you control.

1. `workers.dev` and preview URLs are off. Both are `false` in the config, so the first deploy
   leaves them off. Confirm that neither the `workers.dev` address nor a preview address for the
   Worker serves the app. If either does, set it to `false` in `wrangler.local.jsonc` and deploy
   again.
2. An unauthenticated request to the organizer area is sent to Access. Make this request after
   the `workers.dev` and preview URL check above, so you test the final configuration:

   ```sh
   curl -sI https://santa.example.com/organizer
   ```

   Expect `302` with a `Location` that points at Access sign-in. A `403` page from the app
   instead means the request reached the Worker without Access in front of it: fix the Access
   application's paths and domain. The Worker refuses such a request on its own, but Access
   must sit in front.
3. Passkey sign-in works, and the Access token carries an `email` claim. This is unverified in the
   design and has to be tested live.
4. The match page works without signing in: create a drawing, draw, and open a private link from
   a test email.
5. SPF, DKIM and DMARC pass on a delivered test email, and delivery works to two different mail
   providers.
6. The Worker logs contain no names, emails or tokens.

### Notes for contributors

`worker-configuration.d.ts` holds the generated `Env` types and is committed. Regenerate it with:

```sh
npm run types
```

The script runs `wrangler types` against `wrangler.template.jsonc`, reading secret names from
`.dev.vars.example`. It never reads `wrangler.local.jsonc`, so no real values enter the output.
Run it only when you change a binding or variable in the template, or a name in
`.dev.vars.example`. Running your own copy does not need it.

## License

[AGPL-3.0-only](LICENSE). If you run a modified copy as a public service, you must offer its
source to its users.

## Contributors

![Contributors](https://contrib.rocks/image?repo=rubicon/rubicon-secret-santa)
