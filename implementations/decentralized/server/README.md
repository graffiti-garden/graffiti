# Graffiti Server

This code implements the server side of the
[decentralized Graffiti architecture](../). It provides the account UI,
identity and OAuth/WebAuthn flows, storage buckets, and inboxes. The official
deployment is at [graffiti.actor](https://graffiti.actor/) as a [Cloudflare worker](https://developers.cloudflare.com/workers/) but we are actively looking to host
additional servers on other services. Contact us if you are interesting in hosting a Graffiti server.

## Overview

- The `web` directory contains the frontend interface for
  account creation and management as well as the Oauth authorization
  frontend. It is written with [Vue](https://vuejs.org/) and during
  deployment it is compiled with [Vite](https://vitejs.dev/) into
  to a set of static files.
- The `worker` directory contains the server-side logic. It is written
  using [Hono](https://hono.dev/).
  - The `worker/api` directory contains the API endpoints that are exposed
    to the client. These include endpoints for storing and retrieving data
    from storage buckets, and endpoints for sending and receiving messages
    from inboxes.
  - The `worker/app` directory contains the rest of the server application
    logic needed by the front end.

## Local development

After `npm ci` at the repository root:

```sh
cd implementations/decentralized/server
npx wrangler d1 migrations apply graffiti-db --local
npm run dev
```

This will start two local web servers for the front and back ends
respectively. Make sure to interact via the *front end* endpoint at
[https://localhost:5173](https://localhost:5173). You will need to click
through a "self signed certificate" warning.

As you change either the front or back end, the server will automatically
reload.

## Deployment

For first time deployments:

1. [Create a D1 database](https://developers.cloudflare.com/d1/get-started/#2-create-a-database) either
   using the Cloudflare dashboard or the `wrangler` CLI:

   ```bash
   npx wrangler d1 create graffiti-db
   ```

   Copy the database name, and ID into your `wrangler.toml` file:

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "graffiti-db"
   database_id = "12345678-YOUR-DATA-BASE-ID0000000000"
   ```

2. [Create an R2 bucket](https://developers.cloudflare.com/r2/get-started/#2-create-a-bucket)
   using the Cloudflare dashboard.

   Copy the database name into your `wranger.toml` file:

   ```toml
   [[r2_buckets]]
   binding = "STORAGE"
   bucket_name = "graffiti-bucket"
   ```

3. Update `BASE_HOST` and `[[routes]]` to reflect your production domain.

4. Run `npm run deploy` to deploy the application.

In the future, simply run `npm run deploy` to update the application.

### Response compression

In Cloudflare, create a
[Compression Rule](https://developers.cloudflare.com/rules/compression-rules/create-dashboard/) with the following settings:

- Name: Compress Everything
- If incoming requests match…: All incoming requests
- Compression options: Custom > Auto

## OAuth TODOs

- **Service scopes:** An OAuth token can access all services belonging to its
  account, even if the client requested only one. However, this is not much of an issue as an account only ever has three services: one bucket, personal inbox, and shared inbox, and presumably access to one is granted
  with access to the others.
- **PKCE:** A code seen in an OAuth redirect URL could be exchanged by someone
  other than the client, for example a malicious browser extension or a local
  redirect interceptor. This is a less likely path in the current flow. Later,
  bind each code to a client-held verifier using S256 PKCE.

### Personal inbox cutover

A personal inbox's opaque service ID contains its P-256 public key. Anyone can seal a
delivery with JOSE ECDH-ES and AES-256-GCM. The owner authorizes a full export and
filters the decrypted messages locally. The account portal asks new owners to save a
recovery file. An app can reopen a key cached in its own Cache API partition under
the same OAuth grant. A new grant, partition, or device needs the recovery file.
If the browser blocks Cache API storage, reloading the iframe requires the file again.
A Node client reads the file selected by `GRAFFITI_PERSONAL_INBOX_KEY_FILE`.
Losing all copies of that file and the unlocked cache loses access to the mailbox.

For existing accounts, freeze personal inbox writes during cutover. Run these
commands from the server package with Node 24 or later and the workspace dependencies
built. Each owner runs the first command on their own device and publishes its
printed service entry as `graffitiPersonalInbox` using their existing DID controller.

```sh
npm run migrate:personal -- enroll OLD_INBOX_URL inbox-key.json
npx wrangler d1 export graffiti-db --remote --output backup.sql
sqlite3 snapshot.sqlite < backup.sql
npm run migrate:personal -- migrate snapshot.sqlite https://your-host.example personal.sql
npx wrangler d1 execute graffiti-db --remote --file personal.sql
```

The operator runs the remaining four commands. The generator reads each account's
published PLC document and requires every personal inbox to have an enrolled owner
at this host. It emits sealed rows, removes their tag indexes, and switches the
service IDs. It preserves message IDs, arrival order, and pins. Apply the complete
delta to the frozen source database. Deploy the updated clients and restart the worker
before admitting writes. Existing users sign in again to pick up the new inbox URL.
Updated clients refuse an unsupported personal service before sending a delivery,
including when the endpoint comes from a saved session.
The delta is repeatable on that snapshot. Historical plaintext backups need separate
retirement. This format provides mailbox confidentiality with a long-lived recipient
key. The host can still observe the inbox, delivery times, ciphertext sizes and pins.
