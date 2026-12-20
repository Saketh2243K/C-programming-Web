# KRYTH CStudio

## Build

Install the build dependency and generate the static site:

```sh
npm install
npm run build
```

Deploy the contents of `dist/` to an HTTPS static web host. The generated `styles.css` is local; the site does not use Tailwind's development CDN or load web fonts from a third party.

## Automated checks

Install Playwright's Chromium once, then run the smoke, mobile, privacy-flow, persistence, and accessibility checks:

```sh
npx playwright install chromium
npm test
```

The test command rebuilds and serves `dist/` automatically.

## Editor and learning features

- New workspaces start empty. Use **+** in Explorer to create a `.c`, `.h`, `.txt`, or `.csv` file. No sample-program panel or default `main.c` is included; guided lessons are available separately.
- **C Assist** provides local inline completions for common C keywords, library functions, and identifiers found in the workspace. Type a prefix, press `Ctrl+Space` to request a suggestion, `Tab` to accept, or `Esc` to dismiss. It is heuristic completion, not an AI model or a language server.
- **Run behavior**: Run compiles only the selected `.c` file, so other programs in the workspace cannot introduce extra `main()` functions. Non-C files such as headers and data files remain available as supporting files. Other `.c` files are not linked into that run.
- **Program input**: With Local Fallback selected, an empty stdin box, and Interactive enabled, supported `scanf()` calls pause the program and accept input inline; execution resumes at the same point, including across multiple calls. Local Fallback supports only a subset of C. Remote GCC/Clang use one-shot compile requests and cannot pause for terminal input—provide all input in the **Input (stdin)** panel before running.
- **Format** adjusts structural indentation while ignoring braces inside comments and string/character literals. It does not reflow expressions or replace `clang-format`.
- **Lessons** includes starter programs (loaded into `lesson.c`) and exact stdin/stdout tests. Choose Local Fallback for offline practice; it supports only a subset of C. GCC/Clang lesson checks use the remote compiler and send each test input through the Supabase proxy to Wandbox after consent.
- **Import / Export** uses a versioned JSON workspace file. Imports are limited to 2 MB, 50 files, and 1 MB of combined source.
- **Share** creates a URL-fragment link for workspaces up to 12 KB encoded. Anyone with the link can read its source; the fragment is not sent to KRYTH CStudio's web server. Loading a link requires an explicit confirmation and replaces the current workspace.

## Privacy and compiler service

The workspace is saved in the current browser's local storage. When a user chooses GCC or Clang, the selected C source file, supporting workspace files, compiler flags, and stdin are sent to the KRYTH CStudio Supabase Edge Function, which forwards the compile request to Wandbox. KRYTH CStudio asks for confirmation before the first remote run in each page session. Do not enter secrets in the IDE.

The local JavaScript fallback is a limited teaching/demo runner, not a complete C compiler. Its inline `scanf()` mode preserves execution state for supported programs but does not support all C syntax or `scanf()` formats. GCC/Clang compilation requires an internet connection and availability of Wandbox; remote execution consumes stdin in one batch and cannot provide a pause/resume terminal with the current static-hosting setup.

Share links contain workspace data in the URL fragment. The fragment is not sent to KRYTH CStudio's web host, but anyone with the link can read the encoded source. The Supabase URL and publishable key in `supabase-config.js` are public client configuration; never put a Supabase secret/service-role key in the static site.

## Supabase compile proxy setup

The frontend is wired to call the Supabase Edge Function at `/functions/v1/compile`, but the function and database migration still need to be deployed to your project. The function forwards only validated requests to the fixed Wandbox API endpoint; it does not execute C itself. It applies default limits of 10 compile requests per client IP per minute and 100 per day, backed by atomic Postgres RPCs. The request origin is checked against `CSTUDIO_ALLOWED_ORIGIN`. CORS is not authentication; the function is intentionally public for this no-account beta, so verify that the IP headers are set by Supabase's gateway before broad promotion.

### Deploy the Edge Function

1. Install the Supabase CLI and authenticate locally with `supabase login`; do not share your login token.
2. Link this workspace to the project and apply the rate-limit migration:

   ```sh
   supabase link --project-ref szxkhjnlqzselpzxtgff
   supabase db push
   ```

3. Generate a private HMAC key locally with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. In Supabase Dashboard → Edge Functions → Secrets, set `RATE_LIMIT_HMAC_KEY` to that value and set `CSTUDIO_ALLOWED_ORIGIN` to the exact HTTPS origin where KRYTH CStudio will be hosted (no trailing slash). Do not send the HMAC key here. For local function development, use a local-only origin such as `http://127.0.0.1:4173`.
4. Deploy the function:

   ```sh
   supabase functions deploy compile
   ```

5. Run `npm run build` and publish `dist/` to your HTTPS static host. The site origin must exactly match `CSTUDIO_ALLOWED_ORIGIN`. For local development, update that setting to your local origin, then restore the production origin before launch.

The database stores only HMACs of client IPs, not raw addresses or source code. The function limits each request to 1 MB of combined source, 100 KB of stdin, 50 files, a fixed compiler/flag allowlist, and a 10-second Wandbox timeout. Old rate-limit rows are pruned in small batches as requests arrive. If Supabase does not provide a trustworthy client-IP header in your deployment, do not treat IP limiting as robust; add a verified edge/WAF layer or require authenticated users before increasing traffic.
