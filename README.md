# ShopNest

A production-oriented full-stack e-commerce application built with React, Node.js, Express and
MongoDB — an original brand inspired by large Indian marketplaces, not affiliated with or
copying any existing brand's branding, logo, or design.

"Production-oriented" here means: the things that would actually bite you in a real deployment
(overselling stock under concurrent checkouts, trusting the client for prices, a missing env
var causing a confusing runtime error instead of a clear one) have been addressed. It does not
mean "enterprise-grade" or "battle-tested at scale" — see **Known limitations** at the bottom
for what that would still take.

> **Payments are simulated.** No real payment gateway is contacted and no real money is ever
> charged, by design — see "Demo payment" below.

---

## Features

- Product catalog with search, filters (category, price, rating, brand, availability), sorting
  and backend pagination
- Product details with image gallery, variants, quantity selector and related products
- Cart that persists on the server for logged-in users and in `localStorage` for guests
- JWT authentication with bcrypt password hashing, plus a real password-reset flow (hashed,
  expiring tokens emailed to the user — not a fake "check your email" message)
- Saved delivery addresses (add / edit / delete / select at checkout)
- Multi-step checkout: address → order summary → demo payment
- Demo payment methods: Demo UPI, Demo Card (fixed test card number), Cash on Delivery
- Order creation with server-side price verification, atomic stock reservation, and duplicate-
  submission protection (see "How order creation actually works" below)
- Order confirmation email via Nodemailer (HTML, responsive) — skipped gracefully, without
  crashing the order flow, if email isn't configured
- Order history, order details with a status progress indicator
- Admin dashboard: manage products (add/edit/remove) and update order status
- Responsive design (360px → 1440px+), loading skeletons, empty states, toasts, confirm dialogs
- Rate limiting on auth/payment endpoints, security headers via Helmet, a health check endpoint,
  and graceful shutdown on SIGTERM/SIGINT
- 41 seeded products across 9 categories with realistic ₹ pricing
- A unit test suite covering pricing math, validation, auth middleware and error handling

## Architecture

```
shopnest/
├── client/                  # React + Vite frontend
│   └── src/
│       ├── components/      # Header, Footer, ProductCard, ProductImage, forms, dialogs…
│       ├── pages/           # Route-level pages, including admin/
│       ├── layouts/         # MainLayout wrapper
│       ├── context/         # AuthContext, CartContext, ToastContext
│       └── services/        # Axios client
├── server/                  # Express backend
│   ├── config/               # DB connection
│   ├── controllers/          # Route handlers — the actual business logic
│   ├── middleware/           # auth, rate limiting, error handling
│   ├── models/                # Mongoose schemas
│   ├── routes/                 # Express routers (thin — just wiring)
│   ├── seed/                    # Seed script + 41 product dataset
│   ├── tests/
│   │   ├── unit/                  # No database required — run with `npm test`
│   │   └── integration/            # Real HTTP + real MongoDB — see "Testing" below
│   └── utils/                       # JWT helper, pricing math, email sender + template
├── .env.example
├── .gitignore
└── README.md
```

**Why this stack:** MongoDB's document model fits a product catalog with per-category variable
fields (specifications, variants) more naturally than forcing every product into the same rigid
columns a relational schema would need. Express + a plain controller/route split keeps the
backend easy to trace end to end without an ORM-style service-layer abstraction on top of
Mongoose that this project's size doesn't need. JWT (rather than server-side sessions) keeps the
backend stateless, which matters if it's ever deployed behind more than one instance.

## How authentication actually works

- Passwords are hashed with bcrypt in a Mongoose `pre('save')` hook on `User` — never stored or
  returned in plaintext. `toSafeObject()` strips the hash (and password-reset fields) before any
  user object goes back to the client.
- On login, the server signs a JWT (`JWT_SECRET`, expiring per `JWT_EXPIRES_IN`) and returns it
  in the JSON body. The client stores it in `localStorage` and sends it as
  `Authorization: Bearer <token>` on every request via an Axios interceptor.
- Protected routes run through `protect` middleware, which verifies the JWT and loads the user;
  admin routes additionally run `adminOnly`, which checks `req.user.role === 'admin'`. Both are
  enforced server-side — hiding a button in the UI is not how admin access is actually protected.
- **Password reset:** requesting a reset always returns the same generic message, whether or not
  the email exists, so the endpoint can't be used to enumerate registered accounts. If the
  account exists, a random 32-byte token is generated, only its SHA-256 hash is stored (with a
  30-minute expiry), and the raw token is emailed as a reset link. The reset endpoint hashes the
  incoming token and looks up a non-expired match — same principle as the password itself, never
  store the secret you'll need to compare against later in a reversible form.

## How order creation actually works

This is the part of the app most worth understanding, because it's where most real e-commerce
bugs live.

1. **Prices and totals are never trusted from the client.** `createOrder` re-fetches every cart
   item's product from MongoDB and recalculates subtotal/discount/delivery/total from
   `utils/pricing.js` — the same function the cart preview uses, so what a user sees in their
   cart and what they're charged come from one shared calculation, not two copies that could
   drift apart.
2. **Stale-cart detection.** The client sends the total it displayed on the payment screen
   (`expectedTotal`). If that no longer matches what the server just calculated — a price
   changed, someone else bought the last unit — the server responds `409` with *"Some items in
   your cart have changed. Please review your cart before placing the order."* instead of
   silently charging a different amount. The server's own calculation is still what determines
   the real total; `expectedTotal` is only used for this staleness check.
3. **Atomic stock reservation.** Stock is decremented with a single conditional update per item —
   `findOneAndUpdate({ _id, stock: { $gte: quantity } }, { $inc: { stock: -quantity } })` — so
   two concurrent checkouts for the last unit can't both succeed. If any item in a multi-item
   cart fails to reserve, everything already reserved in that attempt is put back before
   returning the error. (This isn't a multi-document MongoDB transaction — that needs a replica
   set, which a single local `mongod` doesn't run by default. Atlas gives you one for free; on a
   replica set, wrapping this in a real transaction would be the next step.)
4. **Duplicate-submission protection.** The client generates one `clientRequestId` per checkout
   attempt (not per click) and sends it with the order. If the same id arrives again — a retried
   request after a flaky network response, an accidental double-click that got past the
   disabled-button guard — the server returns the *original* order instead of creating a second
   one. A race where two identical requests land at almost the same instant is caught by a
   unique index on `clientRequestId` in the database itself, not just application logic.
5. **Email never blocks the order.** `sendEmail()` returns `{ sent: false }` instead of throwing
   if SMTP isn't configured or fails, so a broken mail server can't turn a successful order into
   a failed one. The order success page tells the user honestly whether the email went out.

## Online (Razorpay) checkout: reserving the order

Real card/UPI payments are being built in phases. So far (all behind `RAZORPAY_ENABLED=true`, off by default):
`POST /api/orders/online` creates the order in **Awaiting Payment** status with the stock **reserved** and a
15-minute payment deadline. It collects no money, calls no payment provider and does not empty the cart.

- The total is calculated on the server from the cart; nothing in the request can set price, status or payment fields.
- `clientRequestId` is required, so a double click or a lost response returns the same order instead of reserving twice.
- A customer can have **one** unpaid online order at a time (enforced by a unique database index, so two simultaneous
  requests cannot both reserve stock). A second attempt gets a `409` naming the pending order.
- An order whose deadline passed is expired (status `Expired`, stock returned exactly once) before a new one is made.
  The customer can also cancel an unpaid order, which returns the stock too.
- Until the later phases exist (Razorpay order, payment confirmation, an automatic expiry job), do **not** enable
  `RAZORPAY_ENABLED` on a real shop: an order that is never paid would hold its stock until the customer next
  checks out or cancels. After upgrading, run `npm run indexes:check` to create the new index.


### Online (Razorpay) checkout: creating the gateway order

`POST /api/payment/razorpay/order` with `{ "orderId": "<id from POST /api/orders/online>" }` (login required, rate limited, only when `RAZORPAY_ENABLED=true`).

- The amount is the **stored order total** converted to integer paise on the server. Nothing about money is read from the request.
- The server calls Razorpay's Orders API (Node's built-in `fetch`, no SDK, 10 s timeout) and stores one `Payment` record (`provider: razorpay`, status `Created`, `gatewayOrderId`, `gatewayAmountPaise`).
- A retry (refresh, double click) returns the same gateway order. The database allows only one open Razorpay payment per order.
- If the order's payment window has closed, the order is expired, its stock is returned, and the endpoint answers `410`.
- The response contains the public key id, the Razorpay order id, amount and currency. The key secret is never sent to the browser or logged.
- Nothing is marked paid here. That happens only after signature verification / webhook (later phases).
- Tested with an injected fake gateway. The real Razorpay API has not been called from this code yet; try it once with **test** keys.

### Online (Razorpay) checkout: verifying the payment

`POST /api/payment/razorpay/verify` with `{ orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature }` (the three `razorpay_*` values are what Checkout hands the browser after payment).

1. The payment record must belong to the logged-in user, that order and that gateway order.
2. The signature is checked: HMAC-SHA256 of `order_id|payment_id` with the key **secret**, constant-time comparison.
3. The server then asks Razorpay for the payment (`GET /payments/:id`). Only status `captured`, for exactly the expected amount in paise, in INR, on the expected gateway order, counts as paid.
4. The order moves `Awaiting Payment -> Placed`, payment status `Paid`, linked to the Payment; the cart is emptied and the confirmation email is sent (both best effort).

Responses: `200 paid`, `202 pending` (authorized / not captured yet), `409` for a failed payment, or `409 review` when money arrived but the order cannot be completed.

A payment that cannot be honoured is **never silently accepted or dropped**. It is stored with `needsReview: true` and a `reviewReason`: `gateway_mismatch` (wrong amount/currency/order), `paid_after_order_closed` (order already expired or cancelled; money is recorded as Captured and still needs a refund), or `second_capture` (another payment already paid this order). Verifying twice, or two requests at once, pays the order only once. The webhook uses the same finalizer.

Tested with a fake gateway, not the real Razorpay API.

### Online (Razorpay) checkout: the Checkout page

When `RAZORPAY_ENABLED=true`, `GET /api/payment/config` also reports `razorpayEnabled: true` (a flag only, never keys) and the Checkout payment step offers **Pay Online**. The flow:

1. `POST /api/orders/online` reserves the order and its stock for 15 minutes.
2. `POST /api/payment/razorpay/order` creates the gateway order.
3. Razorpay's Checkout window (loaded from `checkout.razorpay.com`) opens.
4. On success the browser sends the result to `POST /api/payment/razorpay/verify`. Only the server's `200` leads to the success page.

If the window is closed or the payment fails, the order keeps the stock until it expires, and the page offers **Pay for this order** or **Cancel it**. If the payment succeeded but our server could not be reached, the page keeps the proof and shows **Confirm payment** (no second charge). My Orders shows `Awaiting Payment` and `Expired` badges.

The client has no automated tests; the server side is covered by the unit tests. Try the whole flow once by hand with Razorpay **test** keys (test card/UPI from Razorpay's docs) before enabling it for real.

### Online (Razorpay) checkout: webhooks

`POST /api/payment/razorpay/webhook` lets Razorpay tell the server what happened even if the customer closes the browser. In the Razorpay dashboard (Settings -> Webhooks) add `https://<your-api-host>/api/payment/razorpay/webhook`, set a webhook secret (this is `RAZORPAY_WEBHOOK_SECRET`, different from the key secret) and tick `payment.captured`, `order.paid`, `payment.authorized` and `payment.failed`.

- The route is mounted **before** the JSON parser and reads the raw bytes: the `X-Razorpay-Signature` (HMAC-SHA256 of the raw body, webhook secret, constant-time compare) is checked first. Unsigned or malformed requests get `400` and touch nothing.
- Every event id is stored once (`WebhookEvent`, unique index). A repeated delivery answers `200 duplicate` without acting again. Only ids, a hash and a status code are kept, never the payload (it holds emails and phone numbers).
- `payment.captured` / `order.paid` use the same idempotent finalizer as the browser verify endpoint, so the browser and the webhook racing still pay the order exactly once. `payment.authorized` and `payment.failed` only update the payment record; nothing is paid by them.
- An unexpected failure answers `500` so Razorpay retries (it retries for about 24 hours). Events for unknown orders, unknown event types and malformed payloads are acknowledged with `200` and stored as `ignored`.
- If a worker crashes mid-event, the claim goes stale after 2 minutes and the next delivery takes it over.
- Local testing needs a public URL (a tunnel such as ngrok) pointed at your local server. Not tested against the real Razorpay yet.

### Online (Razorpay) checkout: the reconciler (expiry and missed payments)

`utils/paymentReconciler.js` is the safety net under the browser verify step and the webhook. Each run:

1. **Finishes captures we recorded but never turned into a paid order** (a crash between the two steps), without calling Razorpay.
2. **Asks Razorpay** (`GET /orders/:id/payments`) about unpaid online orders older than 5 minutes; a captured payment pays the order through the same finalizer, even after the deadline.
3. **Expires** orders still unpaid 5 minutes after their 15-minute window (the grace covers a payment started at the last second), gives their stock back once and closes the open payment record.
4. **Returns stock** for `Expired` orders whose release failed half-way.

It never expires an order it could not check: if Razorpay is unreachable the order is left for the next run. It is safe to run repeatedly and from several instances.

- Inside the server it runs every minute while `RAZORPAY_ENABLED=true` (set `PAYMENT_JOBS=false` to turn the timer off, e.g. if you use a scheduler instead).
- Or run it by hand / from cron: `npm run reconcile:payments` (prints a JSON report; exit code 1 if any order errored).

Not tested against real MongoDB or the real Razorpay API.

### Online (Razorpay) checkout: cancelling and refunds

Cancelling an order that was paid online (customer, up to Packed, or admin, up to Delivered) now cancels it, returns the stock, and sends a **full refund** through Razorpay.

- The order is cancelled first; its payment status stays `Paid` until Razorpay has **accepted** the refund, so a refund that did not go through is never shown as done. The response then carries `refundPending: true` and the order page tells the customer it will be retried automatically.
- Before creating a refund the server asks Razorpay which refunds the payment already has. A full-amount refund that has not failed is adopted, so a retry after a crash or timeout can never refund twice. One claim per payment, stale claims (2 min) are taken over.
- The reconciler (every minute, or `npm run reconcile:payments`) retries every cancelled-but-still-`Paid` order and every abandoned claim.
- If Razorpay is switched off the order is still cancelled and the refund waits until it is switched on again.
- Money that arrived for an order that could not be completed (`needsReview`): `GET /api/admin/payments/review` lists them, `POST /api/admin/payments/:id/refund` refunds a `paid_after_order_closed` or `second_capture` payment in full. It refuses the payment that paid a live order (cancel that order instead).
- Razorpay's `refund.failed` webhook flags the payment `refund_failed` for a human (typically a closed bank account); it is not retried automatically, which would only create more failing refunds. `gateway_mismatch` payments (wrong amount) are never auto-refunded: handle them in the Razorpay dashboard.
- Only full refunds. Delivered orders are not cancellable, so no refund path exists for returns yet.
- There is no admin screen for the review list yet, only the API. Not tested against the real Razorpay API or a real database.

### Testing the payment flow for real (local MongoDB + Razorpay test mode)

The unit tests use in-memory fakes. Nothing below has been run by the author of the code: it is the checklist for the first real run.

**1. A local MongoDB.** No replica set is needed (the code uses single-document atomic updates, not transactions). Either install MongoDB Community Server, or with Docker: `docker run -d --name shopnest-mongo -p 27017:27017 mongo:7`.

**2. Database checks** (from `server/`; use throwaway database names for tests):

```bash
# the real-database tests: indexes, races, the whole online-payment flow, refunds
MONGO_URI_TEST=mongodb://127.0.0.1:27017/shopnest_test npm run test:integration

# are the indexes the payment code relies on present in your dev database?
npm run indexes:check
npm run indexes:check -- --apply --confirm-db=<your database name>   # creates missing ones, never drops
```

Windows PowerShell: `$env:MONGO_URI_TEST="mongodb://127.0.0.1:27017/shopnest_test"; npm run test:integration`. Read every failure before deciding whether the code or the test is wrong: these tests have never run against a database.

**3. Razorpay test mode.** Create a Razorpay account, switch the dashboard to **Test mode**, and generate test API keys. In `server/.env` (never commit it): `RAZORPAY_ENABLED=true`, `RAZORPAY_KEY_ID=rzp_test_...`, `RAZORPAY_KEY_SECRET=...`, `RAZORPAY_WEBHOOK_SECRET=<a long random string you choose>`.

**4. Webhook from the internet.** Razorpay must reach your laptop: run a tunnel (for example `ngrok http 5000`), then in the dashboard (test mode) add a webhook `https://<tunnel-host>/api/payment/razorpay/webhook` with the same secret and the events `payment.captured`, `order.paid`, `payment.authorized`, `payment.failed`, `refund.failed`.

**5. Walk through these by hand** (start server and client, log in, add something to the cart):

| Try | Expect |
|---|---|
| Pay Online, pay with UPI id `success@razorpay` (Razorpay's test UPI) | Success page; order `Placed`/`Paid`; one confirmation email; cart empty |
| Pay Online, close the window | Checkout shows "Pay for this order" / "Cancel it"; stock stays held |
| Pay Online, pay with `failure@razorpay` | Error shown inside the window; you can retry there |
| Pay, then immediately close the tab | Order still becomes Paid via the webhook (check server log / `WebhookEvent`) |
| In the dashboard, **resend** a delivered webhook | Server answers `200 duplicate`; nothing changes |
| Start an online order and wait 20+ minutes (or `npm run reconcile:payments` after editing `paymentExpiresAt`) | Order `Expired`, stock back |
| Cancel a paid online order | Order `Cancelled`, payment `Refunded`; the refund appears in the dashboard (test mode) |
| Stop the tunnel, pay, restart it | Payment confirmed by the browser step or the reconciler, never lost |

**6. Before going live:** live keys only in the production environment (`NODE_ENV=production` refuses test keys in dev and live keys outside production), `ENABLE_DEMO_PAYMENTS` unset in production, indexes applied to the production database, HTTPS everywhere, `TRUST_PROXY` and `CLIENT_URL` set, secrets rotated (old seed passwords are still in git history), and one real low-value payment plus refund done and checked in the dashboard.

### Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request (GitHub -> Actions tab):

1. **Server unit tests** (`npm test`).
2. **Client build** (`npm run build`).

`.github/workflows/integration.yml` runs the **real-database tests** (`npm run test:integration`, with a `mongo:7` service container) only when you start it by hand: Actions -> "Real-database tests (manual)" -> Run workflow. It never runs automatically, so it cannot break the main checks. These tests have never run before the first manual run, so a red result may be a bug in the code or in the test: open the failed step and read the message. Once it passes, add `push`/`pull_request` triggers to make it automatic.

Not covered by CI: anything that needs real Razorpay (test-mode keys and a public webhook URL), see "Testing the payment flow for real".

## Order status rules and cancellation

- Statuses only move forward: Placed → Confirmed → Packed → Shipped → Out for Delivery → Delivered.
  `Delivered` and `Cancelled` are final. An admin can cancel any order before it is Delivered.
- A customer can cancel their own order up to **Packed** (`PUT /api/orders/:id/cancel`). After that only
  an admin can cancel it.
- Cancelling returns the items to stock **exactly once** (a `stockReleased` flag is claimed atomically
  before any stock is added, so retries and double clicks cannot restock twice) and marks a paid demo
  payment `Refunded`. If giving stock back fails part-way, the partial change is undone and repeating the
  cancel finishes the job.
- Status changes are compare-and-set: if a customer cancels at the same moment an admin ships, one of
  them wins and the other gets a "refresh and try again" (409) instead of silently overwriting.
- An order paid through a real gateway is cancelled the same way and refunded through Razorpay (see "cancelling and refunds" above); a demo-paid order is simply marked Refunded.
- A Cash on Delivery order is marked `Paid` (with a paid date) at the same moment it is marked `Delivered`, in one atomic update. Cancelled COD orders stay `Pending`. COD orders delivered *before* this change keep their old `Pending` status and need a one-off database fix.

## Demo payment

Checkout never contacts a real payment processor — this is explicit by design, not a shortcut.
**Nothing about this flow is production payment processing.** It is a simulator, built so that a
real gateway can later replace the simulator without changing how orders are verified.

- **Demo UPI** — any fake UPI ID in the form `name@upi`
- **Demo Card** — must use the fixed test card `4111 1111 1111 1111`, any future expiry (e.g.
  `12/30`), any 3–4 digit CVV
- **Cash on Delivery** — no payment details required

How it works:

1. `POST /api/payment/demo` calculates the amount **on the server** from the user's cart (same
   pricing code as checkout; the request cannot set an amount or a status) and stores a `Payment`
   record: user, amount, currency, method, status, and a hash of the cart that was paid for. The
   record is marked `simulated: true`. A failed attempt is stored as `Failed` with a static reason —
   card numbers, CVVs and UPI IDs are never stored.
2. It returns the record's server-issued reference as `transactionId`.
3. `POST /api/orders` does **not** trust that value as proof of anything. It looks the reference up
   in the `Payment` records and only accepts a payment that belongs to the same user, used the same
   method, `Succeeded`, hasn't expired (15 minutes) or been used, and whose amount and cart hash
   match the order being placed now. The payment is claimed atomically, so it can back at most one
   order (a unique index on `Order.payment` backs this up). If stock can't be reserved, the claim is
   released so the customer can retry without paying again.
4. The order stores the payment link, the reference and `paymentSimulated: true`. `paymentStatus`
   is set only by the server, never from the request.

"Pay & Place Order" simulates a ~1.2 second processing delay. The checkout screen is clearly
labeled **"DEMO PAYMENT — NO REAL MONEY WILL BE CHARGED."**

## Security measures

- Passwords hashed with bcrypt; JWTs signed with an environment-provided secret and an expiry
- Helmet for security headers (CSP disabled deliberately — this API serves JSON to a separate
  frontend origin, so CORS is the real cross-origin boundary, not a same-origin CSP)
- CORS restricted to `CLIENT_URL`, not `*`
- Rate limiting on `/auth/*` and `/payment/demo` (configurable via env, sensible defaults)
- Server-side authorization on every sensitive route (`protect`/`adminOnly`) — never just a
  hidden UI element
- Server-side validation on auth, address, product and order inputs; malformed requests get a
  `400` with a specific message, never a raw stack trace
- Server-side price/stock verification and atomic stock updates (see above)
- The app refuses to start if `JWT_SECRET` or `MONGO_URI` is missing, rather than starting in a
  broken state and failing confusingly on the first request
- No sensitive identifiers (card numbers, CVV, SMTP passwords) ever get logged or stored. The password-reset link is only logged in local development (`NODE_ENV=development`), and logged email addresses are masked
- Admin product create/update accept only an allowlist of fields (name, description, category, brand, price, MRP, stock, images, specifications, highlights, variants, isActive). Slug, rating, review count, discount percent and anything unknown are refused, and a partial update can never leave the price above the MRP
- In production, server errors (5xx) and process crashes are logged as one JSON line each: time, method, route pattern (e.g. `/api/auth/reset-password/:token`, never the real URL), status, and a scrubbed error message/stack. Request bodies, headers, query strings and params are never logged, and passwords, tokens, emails and database credentials are redacted from messages. The user sees a generic message plus a short `errorId` that matches the log line, so a support report can be traced
- Customers can edit only their name and phone (`PUT /api/auth/me`). Email, role, password and every other field are refused with a `400`, so a profile request can never promote an account to admin
- The admin Users page (`GET /api/admin/users`) is read-only and admin-only. It returns only name, email, phone, role, join date and order count (never password hashes or reset tokens), caps page size at 100, and treats the search box as plain text, so characters like `.*` can't act as a pattern
- Admins manage product categories from the admin Categories tab (add, rename, delete). Renaming updates every product in that category, a category that still has products cannot be deleted, and products can only be saved under a listed category (stored under its official spelling). Shops that already have products get their categories filled in automatically the first time the list is opened
- Sessions can be revoked. Each login token carries the account's token version; "Log out of all devices" (`POST /api/auth/logout-all`) and a password reset bump it, so every older token stops working immediately. Tokens are pinned to HS256, and a database outage during login checks is reported as a server error, not as an expired session. Tokens still live in `localStorage` and last 7 days (`JWT_EXPIRES_IN`); moving them to an httpOnly cookie is a larger change that is not done

## Testing

Two tiers, in `server/tests/`:

- **`tests/unit/`** — no database required. Covers the pricing math, address/product
  validation, the auth middleware (with a mocked `User` model), and the centralized error
  handler's status-code mapping. Run with:

  ```bash
  cd server
  npm test
  ```

  This is around 150 tests and takes a few seconds.

- **`tests/integration/`** — real HTTP requests via supertest against the actual Express app,
  with a real MongoDB connection (register → login → protected route, product listing +
  pagination, admin authorization rejection for a non-admin). These need a **throwaway**
  database — they wipe their collections between test runs:

  ```bash
  cd server
  MONGO_URI_TEST=mongodb://127.0.0.1:27017/shopnest_test npm run test:integration
  ```

  If `MONGO_URI_TEST` isn't set, this suite reports itself as **skipped**, not passed — it does
  not pretend to have verified anything it didn't actually run.

## Prerequisites

- Node.js 18+
- npm
- A MongoDB instance — either a free [MongoDB Atlas](https://www.mongodb.com/atlas) cluster or
  a local MongoDB server
- (Optional, for real emails) SMTP credentials — e.g. a Gmail account with an
  [app password](https://support.google.com/accounts/answer/185833), or any SMTP provider
  (Mailtrap, Brevo, SES, etc.)

## Installation

```bash
cd server && npm install
cd ../client && npm install
```

## Environment variables

```bash
cd server
cp .env.example .env
```

| Variable | Description |
|---|---|
| `PORT` | Port the API runs on (default `5000`) |
| `NODE_ENV` | `development`, `production`, or `test` |
| `CLIENT_URL` | Frontend origin — used for CORS **and** for building the password-reset link sent by email |
| `TRUST_PROXY` | Number of reverse proxies in front of the API (usually `1` on Render/Railway/Nginx). Leave blank locally. Needed so rate limits apply per user instead of to everyone behind the proxy at once. Must be a number, never `true` |
| `MONGO_URI` | Your MongoDB connection string. **Required** — the app refuses to start without it |
| `JWT_SECRET` | A long random string used to sign auth tokens. **Required** — the app refuses to start without it |
| `JWT_EXPIRES_IN` | Token lifetime (default `7d`) |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_USER` / `EMAIL_PASSWORD` / `EMAIL_FROM` | SMTP settings for order confirmation and password-reset emails |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Credentials for the admin account created by the seed script. `ADMIN_PASSWORD` is **required** outside local development (see "Seeding the database") |
| `ENABLE_DEMO_PAYMENTS` | `true`/`false`. Turns the simulated "Demo UPI / Demo Card" payments on or off. Default: **on** in development, **off** in production. With it off, the checkout shows only Cash on Delivery and the server refuses demo payments with `403`. Turning it on in production is allowed (for a public demo) but logs a warning |
| `MONGOOSE_AUTO_INDEX` | `true`/`false`. Whether Mongoose builds indexes at startup. Default: on in development, **off** in production (see "Database indexes") |
| `RAZORPAY_ENABLED` | `true`/`false` (default `false`). Reserved for real Razorpay payments, which are not built yet: today it only validates the settings below. When `true`, the next three are required |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | Razorpay credentials. The key id must look like `rzp_test_...` or `rzp_live_...`; secrets at least 12 characters, and the webhook secret must differ from the key secret. A `rzp_live_` key is refused unless `NODE_ENV=production`, and demo payments plus Razorpay together are refused in production |
| `RATE_LIMIT_WINDOW_MINUTES` / `RATE_LIMIT_AUTH_MAX` / `RATE_LIMIT_PAYMENT_MAX` | Optional — override the default rate limits on auth/payment endpoints |

**Never commit your real `.env` file.** `.gitignore` already excludes it.

If email variables are left blank, the app does **not** crash — it logs a warning and skips
sending, and the order success page / password-reset flow degrade honestly rather than lying
about what happened.

## MongoDB setup

- **Atlas:** create a free cluster, add a database user, allow your IP, and copy the connection
  string into `MONGO_URI` (include a database name, e.g. `.../shopnest?retryWrites=true...`).
- **Local:** install MongoDB Community Server, run `mongod`, and use
  `mongodb://127.0.0.1:27017/shopnest`.

## Database indexes

The app depends on unique and partial indexes: one account per email, unique product slugs, one cart per
user, one review per user per product, one payment per order, no duplicate webhook events, and so on.
Declaring them in a Mongoose schema does **not** guarantee they exist in the database you deployed to,
and a unique index cannot be built over data that already has duplicates.

- **Development and tests:** Mongoose builds the indexes automatically on startup, as before.
- **Production (`NODE_ENV=production`):** automatic index building is **off**. Building an index on a large
  collection at startup can be slow, and a failure there is only logged, not a crash. Create the indexes
  deliberately instead (below). To turn automatic building back on, set `MONGOOSE_AUTO_INDEX=true`
  (`false` forces it off in development). Any other value stops the server at startup.

Run the check against the real database before the first deploy and after every deploy that changes a model:

```bash
cd server
npm run indexes:check                                   # read-only report on every model
node scripts/phase1-indexes.js --apply --confirm-db=<database name>   # create what is missing
```

The script only ever creates missing indexes. It never drops one, and it refuses to build a unique index
over duplicate data (it lists the duplicates instead).

## One-off repair: old Cash on Delivery orders

Before "delivering a Cash on Delivery order settles its payment" was added, such orders could be marked
Delivered and stay "Pending" forever. New deliveries settle automatically; this repairs the old ones.
It changes only orders that are Cash on Delivery **and** Delivered **and** still Pending, marking them Paid
(`paidAt` is set to the order's last-updated time, the closest record of delivery). It starts as a
read-only dry run:

```bash
cd server
npm run fix:cod-delivered                                         # dry run: lists order ids, changes nothing
node scripts/fix-cod-delivered.js --apply --confirm-db=<database name>   # do it
```

Running it twice is safe; the second run finds nothing.

## Seeding the database

```bash
cd server
npm run seed          # insert 41 products + create the admin account
npm run seed:destroy   # wipe seed-managed data
```

Creates an admin account using `ADMIN_EMAIL`/`ADMIN_PASSWORD` from `.env`.

- Outside an explicit `NODE_ENV=development` or `test` (that includes `production` and an unset
  `NODE_ENV`), `ADMIN_PASSWORD` is **required** and must be strong: at least 12 characters with
  upper-case, lower-case, a digit and a symbol, and no common words or sequences. The seed aborts
  with a clear error, before connecting to the database, if it is missing or weak.
- In `development`/`test` against a local MongoDB only, a missing `ADMIN_PASSWORD` falls back to a
  development-only default and prints a warning. That fallback is never used for any other
  environment or for a non-local database.
- Passwords are never printed by the seed script.

## Running the app

```bash
# Terminal 1 — backend (http://localhost:5000)
cd server && npm run dev

# Terminal 2 — frontend (http://localhost:5173)
cd client && npm run dev
```

Vite proxies `/api` to `http://localhost:5000` in dev. Visit **http://localhost:5173**.

For production builds:

```bash
cd client && npm run build   # outputs client/dist — deploy as static files
cd server && npm start
```

## Deployment notes

Nothing here is hardcoded to a specific host — configure these once you pick providers:

- **Frontend:** any static host (Vercel, Netlify, Cloudflare Pages…). Build command
  `npm run build`, output directory `client/dist`. If the frontend and backend are on different
  hosts, set `VITE_API_URL=https://your-backend.example.com` **when building** the client (Vite bakes
  it into the files, so rebuild after changing it; see `client/.env.example`). Without it the client
  calls `/api` on its own site, which works with `npm run dev` (Vite's proxy) or when one host serves both.
  A malformed value, or plain `http://` for a non-local host, fails the build's first page load with a
  clear message instead of calling the wrong place.
- **Backend:** any Node host (Render, Railway, Fly.io, a VPS…). Start command `npm start`,
  working directory `server/`. Set all variables from `.env.example` in the host's environment
  config — the app will refuse to start if `JWT_SECRET`/`MONGO_URI` are missing, which is
  intentional.
- **Database:** MongoDB Atlas (or equivalent managed MongoDB) — a real replica set, which also
  unlocks proper multi-document transactions if the atomic-per-item stock reservation described
  above ever needs to become a true transaction.
- **Email:** a real SMTP provider (Brevo, SES, Postmark…) — the free tier of most of these is
  enough for a small app's order-confirmation volume.
- **CORS:** set `CLIENT_URL` to the deployed frontend's exact origin — the backend does not
  accept `*` for authenticated routes. In production the server logs a warning at startup if
  `CLIENT_URL` is missing or still points at localhost.

## Known limitations

Being upfront about what this is and isn't:

- No image upload pipeline — admin product images are added by URL. `ProductImage` provides a
  fallback for a broken/removed URL so the layout doesn't break, but there's no S3/Cloudinary
  integration.
- No product review submission UI (the `Review` model exists; there's no form for it yet)
- Stock reservation is atomic per item, not across the whole order in one MongoDB transaction —
  see "How order creation actually works" above for why, and what a replica set would enable
- Order numbers (`SN######`) are random 6-digit codes with a uniqueness constraint. A collision
  is very unlikely at this scale; at high volume you'd want a retry loop or a sequential counter
- No automated end-to-end/UI test suite (Cypress/Playwright) — the test suite covers backend
  business logic, not the rendered frontend
- No background job queue — email sending happens inline in the order-creation request. The
  email logic is isolated in `utils/sendEmail.js` specifically so it could move to a queue
  (BullMQ, SQS, etc.) later without touching the order controller's logic
- No CDN/caching layer, no horizontal-scaling configuration — reasonable for a small/medium app,
  not written with 100k concurrent users in mind