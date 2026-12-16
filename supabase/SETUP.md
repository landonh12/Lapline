# Setting up "My sessions" (Supabase + Google sign-in)

Everything here is on free plans. Do the steps in order: Google needs a URL from Supabase, and Supabase needs keys from Google.

## 1. Create the Supabase project

1. Sign up at <https://supabase.com> (signing in with GitHub is fine) and choose **New project**.
2. Name it `lapline`. Choose a **Database password** and save it in your password manager (Lapline never needs it).
   Pick the region closest to you, such as *Central US* or *East US*, and keep the **Free** plan.
3. Wait a minute or two for the project to start.

## 2. Create the tables

1. In the project, open **SQL Editor** → **New query**.
2. Paste all of [`schema.sql`](schema.sql) and press **Run**. It should end with "Success. No rows returned".
   You can run it again safely after later updates.
3. Check **Table Editor**: it should show `files`, `sessions` and `laps`. **Storage** should show two buckets, `logs` and `shared-laps`.

## 3. Note the project's address and public key

Open **Project Settings** → **API Keys** (on older dashboards: **Settings** → **API**) and note:

- the **Project URL**, like `https://abcdefghijklmnop.supabase.co`. It's also shown on the project's home page.
- the **publishable** key (`sb_publishable_…`), or on older dashboards the **anon / public** key (a long `eyJ…` string).

Do **not** use the `service_role` or **secret** key anywhere: it bypasses all the access rules.

## 4. Create the Google sign-in client

1. Go to <https://console.cloud.google.com>, sign in, and create a project named `Lapline` (project picker at the top → **New project**).
2. Open **Google Auth Platform** (search for "OAuth consent screen" if you can't find it) → **Get started**:
   - App name `Lapline`, your email as the support email.
   - Audience: **External**.
   - Contact email: yours. Accept the policy and press **Create**.
3. **Branding** (Google asks for this before publishing):
   - App name `Lapline`, your email as user support email.
   - **App logo**: leave it empty. A logo makes Google require a brand review, which can take weeks.
   - Application home page: `https://landonh12.github.io/Lapline/`
   - Application privacy policy link: `https://landonh12.github.io/Lapline/privacy.html`
   - Terms of service: leave empty.
   - Authorized domains: `landonh12.github.io` and your Supabase project's domain, like `abcdefghijklmnop.supabase.co`.
   - Developer contact: your email. **Save**.
4. **Audience** → **Publish app**, so anyone can sign in, not just listed test users. Lapline only asks for
   name, email and profile picture, so Google doesn't need to review the app.
5. **Clients** → **Create client**:
   - Application type: **Web application**, name `Lapline`.
   - **Authorized JavaScript origins**: `https://landonh12.github.io`
   - **Authorized redirect URIs**: your Project URL followed by `/auth/v1/callback`, e.g.
     `https://abcdefghijklmnop.supabase.co/auth/v1/callback`
   - Press **Create** and copy the **Client ID** and **Client secret**. The secret is only shown once, so keep the dialog open until section 5 is done.

## 5. Turn on Google sign-in in Supabase

1. In Supabase: **Authentication** → **Sign In / Providers** (or **Providers**) → **Google**.
2. Enable it, paste the Client ID and Client secret, and **Save**.
3. Optional: under **Email**, turn the provider off. Lapline only uses Google, and Supabase's built-in email sends just 2 messages an hour.

## 6. Tell Supabase where Lapline lives

**Authentication** → **URL Configuration**:

- **Site URL**: `https://landonh12.github.io/Lapline/`
- **Redirect URLs**, add each of:
  - `https://landonh12.github.io/Lapline/**`
  - `http://localhost:8765/**` and `http://127.0.0.1:8765/**` (for testing a local copy)

## 7. Connect Lapline

Put the Project URL and the publishable (or anon) key in [`js/cloud-config.js`](../js/cloud-config.js), commit and push.
The key is meant to be public; the rules from `schema.sql` keep each person's files private.

A **Sign in** button then appears in Lapline's top bar.

## Keeping it free

- **Pausing**: Supabase pauses free projects after a week with no activity. The *Keep Supabase awake* GitHub Action
  (`.github/workflows/keep-supabase-awake.yml`) queries the database every 3 days. GitHub turns scheduled workflows off
  in a repository with no commits for 60 days: if that happens, re-enable it under **Actions**. If the project
  pauses anyway, restore it from the Supabase dashboard.
- **Storage**: the free plan has 1 GB of files for everyone together. Lapline gzips files before uploading, and
  `schema.sql` caps each account at 100 MB (change `104857600` in `storage_quota_left()` to adjust).
- **Weather**: outside air temperatures come from [Open-Meteo](https://open-meteo.com), free for non-commercial use,
  with the credit shown next to them. If Lapline ever becomes commercial, that needs Open-Meteo's paid API.
