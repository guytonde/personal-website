# Zero-knowledge location sharing

The threat model, the key hierarchy, and — the part most designs skip — exactly what removing
a family member does and does not accomplish.

Read this before trusting the system with anything. If a claim here is not one you would be
comfortable defending to somebody whose safety depends on it, it does not belong in the
design.

---

## 1. The claim, stated precisely

**The storage layer cannot decrypt what it holds, because it has never possessed the key
material and has no mechanism by which to obtain it.**

The test for that claim is blunt: *if a court ordered the operator to produce plaintext
location history, could they comply?* Here the honest answer is no — not "we would refuse",
but "there is no procedure that would work". The keys exist only on member devices.

What that rules out, and what it does not, is the rest of this document.

### Four claims that get conflated

| Claim | Means | This system |
| --- | --- | --- |
| Encryption at rest | The disk holds ciphertext; the service decrypts on read | Yes, but irrelevant — see below |
| End-to-end encryption | Plaintext exists only at the endpoints | Yes |
| Zero-knowledge storage | The operator holds no key and cannot obtain one | Yes |
| Metadata privacy | The operator learns nothing from traffic patterns | **Partially. See §6.** |

Most products that say "end-to-end encrypted" mean the first row. The distinction is whether
the operator's key custody is a *policy* or an *architecture*.

---

## 2. Threat model

### Assumed hostile

- **Cloudflare infrastructure is compromised.** An attacker has the Worker's code, its
  bindings, and full read/write on R2 and D1.
- **R2 contents leak.** Every ciphertext blob is public.
- **D1 metadata leaks.** Account handles, device ids, membership history, timestamps.
- **The application server is malicious.** It can serve modified JavaScript, lie in API
  responses, and attempt to substitute keys.
- **A malicious administrator.** Full operational access, indefinitely.
- **Network attackers.** Full read and modify on the wire.
- **Devices are lost.** A phone leaves the family's control while enrolled.

### Explicitly out of scope

- **A compromised device belonging to a current member.** If malware runs as you on your
  unlocked phone, it sees your screen and your decrypted data. Every guarantee here assumes the
  endpoint is honest. No cryptographic design changes this, and anyone claiming otherwise is
  selling something.
- **Coercion of a member.** Someone who can compel a member to unlock their device gets the
  data.
- **Traffic analysis by a global passive adversary.** See §6 — this is only partially mitigated.

### The serve-malicious-JavaScript problem

This is the weakest point of *any* browser-delivered E2EE system, and it deserves naming rather
than burying.

A compromised server can serve JavaScript that exfiltrates keys. No amount of client-side
cryptography prevents this, because the server delivers the client. Mitigations available:

- **Subresource Integrity + a pinned release.** Limits a silent swap, not a deliberate one.
- **A native app.** Ships through an app store with a review and a signature, and is not
  re-delivered on every page load. This is the real answer, and the wire format in
  `src/shared/vault-format.ts` exists so a native client can be written against it unchanged.
- **Signature verification on key envelopes**, which *is* implemented: a substituted epoch key
  fails verification against the registered device key (§4). This stops the server minting its
  own epoch; it does not stop the server shipping code that ignores the check.

**Conclusion: the web client protects against a compromised *storage layer*, not a compromised
*delivery* of the application.** Those are different attacks with different likelihoods — the
first is routine (breaches, subpoenas, misconfiguration, insiders), the second is targeted and
leaves evidence.

---

## 3. Key hierarchy

```
Account Recovery Key (ARK)            256 random bits, shown once, user-held, offline
  ├─ HKDF("vault/recovery-kem/v1") → X25519 private  ┐  a virtual device that every
  └─ HKDF("vault/recovery-sig/v1") → Ed25519 private ┘  epoch is also wrapped to

Device keys                           generated on-device, extractable: false
  ├─ X25519 (KEM)                     receives wrapped epoch keys
  └─ Ed25519 (identity)               signs every object this device uploads

Epoch key  E_n                        256 random bits, per family, per epoch
  └─ wrapped to each member device: ephemeral-static X25519 → HKDF → AES-256-GCM

Blob content key                      HKDF(E_n, random 16-byte salt) → AES-256-GCM
```

Every primitive is Web Crypto. Nothing in this repository implements a cipher, a hash or a
curve — `src/shared/webcrypto.ts` is a naming layer over `crypto.subtle` and nothing more.

### Why these primitives

- **X25519** for key agreement: no parameter choices to get wrong, no invalid-curve attacks,
  constant-time by construction in every implementation.
- **Ephemeral-static** rather than static-static: two envelopes to the same device share no key
  material, and compromising one reveals nothing about others.
- **AES-256-GCM** for content: authenticated, hardware-accelerated everywhere, and the
  authentication tag is what makes tampering detectable rather than merely producing garbage.
- **The header is the AAD.** Epoch, salt and IV travel in the clear but are authenticated, so
  the server cannot rewrite an epoch number to trick a client into using the wrong key.
- **Ed25519** for signatures: small, fast, no malleability, and verifiable inside the Worker so
  invalid uploads are rejected at the edge rather than discovered at decryption time.
- **HKDF** everywhere a key is derived, with a distinct `info` label per purpose. Reusing one
  secret for two purposes is how protocols break; the labels in `KDF_LABELS` are the domain
  separation.

### Extractability: the one deliberate asymmetry

| Key | Extractable | Why |
| --- | --- | --- |
| Device X25519 / Ed25519 | **No** | Script on this origin can *use* the device identity but cannot copy it. An XSS becomes a temporary capability, not a permanent key theft. |
| Epoch key | **Yes** | It must be re-wrappable to a newly enrolled device, which requires reading its bytes. |

The epoch key's extractability is a real exposure, and it is bounded: an attacker who can read
it could equally just decrypt every blob with it. What stays sealed is the key that grants
*future* access.

The cost of non-extractable device keys is that a device cannot be backed up or migrated. A
replacement phone **enrols**, it does not restore. That is what the recovery key is for.

---

## 4. Epochs

A family's data is encrypted under the current epoch key. A new epoch is minted on every
membership change, and may also be minted on a schedule.

### Rotation

1. An owner device calls `POST /api/vault/epoch/begin`. The **FamilyRoom Durable Object**
   allocates epoch *n+1* and captures the list of devices that must receive it.
2. The client generates 256 random bits, wraps them to each captured device, and uploads one
   envelope per device.
3. `POST /api/vault/epoch/commit`. The Durable Object verifies **every** captured device has an
   envelope, then advances `current_epoch`.

Step 3's completeness check is the safety property. Committing with a device missing would
advance the family past a key that device can never obtain, and its owner would simply stop
seeing anyone's location — with no error message, because from their perspective nothing is
wrong.

### Why this needs a Durable Object

Two concurrent rotations — one parent removing a member on a phone while another adds one on a
laptop — would both read `current_epoch = 4`, both allocate 5, and each wrap a *different*
random key. The loser's envelopes are already downloaded by some devices. The damage is silent
and the symptom is "some history stopped loading last Tuesday".

A Durable Object is single-threaded per family, so `beginRotation` is atomic and the second
caller gets a conflict instead of a corrupted epoch. KV would be eventually consistent and let
both through; a D1 transaction would work but adds a single-region round trip to every request.

---

## 5. Membership changes: the exact semantics

### Removing a member

**Future data: genuinely inaccessible.** Everything uploaded after the rotation is encrypted
under a key their device never receives. The server does not enforce this — it *cannot* grant
access it does not have. Even a fully compromised Cloudflare account cannot re-admit them.

**Historical data: they keep what they already had.** This is the part products lie about.

A member present during epoch 4 had the epoch 4 key on their device. If they retained it — and
you have no way to know whether they did — every epoch 4 blob remains readable to them forever.
Deleting the ciphertext from R2 helps only if they had not already downloaded it.

There is no cryptographic fix. "Revoke access to data someone already decrypted" is not a
solvable problem; it is a category error, the same one DRM makes.

What you *can* do is bound the exposure in advance:

- **Rotate on a schedule**, not only on membership change. A weekly rotation means a departing
  member's readable window is at most a week of history plus whatever they kept.
- **Erase old epoch keys.** `pruneExpiredEpochKeys()` runs on every app start and deletes keys
  past the retention window. Once every member's device has forgotten an epoch key, the
  ciphertext still in R2 is unreadable by everyone, including its author.
- **Set a short retention.** `families.retention_days` deletes whole hour buckets from R2
  without reading them.

The API returns these semantics in the response body rather than a bare `200`, and the UI
repeats them, because a user deciding whether to share their location deserves to know that
leaving a family is not the same as unsharing their history.

### Losing a device

Revoke it, then rotate. Revocation stops it uploading and excludes it from future epochs. It
does not reach into the device and delete what it holds — nothing can. Treat a lost enrolled
device as a member removal with the same historical caveat.

### Forward secrecy

Not in the per-message sense. True forward secrecy needs a ratchet, and a ratchet does not fit
shared multi-device state where a phone that was offline for a week must still catch up.

What is provided is **forward secrecy at epoch granularity through key erasure**: once an epoch
key is deleted from every device, past ciphertext is unrecoverable even by a future full
compromise of both the storage and a member device. The granularity is the rotation interval.

If you want continuous group key agreement with real forward secrecy and post-compromise
security, the answer is **MLS (RFC 9420)**. This design is deliberately MLS-shaped — epochs, a
per-epoch group secret, add/remove producing a new epoch — so migrating means replacing the
envelope construction, not the data model.

---

## 6. Metadata: what the server still learns

Encryption does not hide traffic. The complete list of what the operator can observe:

| Observable | Mitigated? |
| --- | --- |
| Opaque family id | n/a — required for routing |
| Opaque device id | n/a — required for access control |
| Object size | **Yes.** Padded to one of seven fixed buckets before encryption. |
| Upload timestamp | **No.** |
| Upload frequency | Partially — `minDistanceM` suppresses fixes that say nothing new. |
| Requesting IP | **No.** |
| Membership and when it changed | **No.** Required for access control. |

**The timing channel is open and is the real remaining leak.** An operator watching upload
timestamps learns when each device is active. Devices that consistently go quiet between 23:00
and 07:00 tell you a sleep schedule and, across members, roughly where the household is in the
world. A device uploading at triple its normal rate is probably in a car.

None of that requires breaking AES.

Padding is in the design rather than being an optimisation precisely because *without* it,
batch size correlates with movement, and movement is most of what you were trying to hide.

Closing the timing channel needs fixed-interval uploads with cover traffic — uploading a
padded dummy blob on a schedule whether or not there is a fix to report. That costs battery and
storage proportional to the schedule, and the trade-off is currently unresolved. It is listed
here rather than being quietly omitted.

---

## 7. What the server enforces

The Worker is untrusted for confidentiality and trusted for access control. It enforces:

- **Membership.** `removed_at IS NULL` on every vault request. A removed member holds a valid
  session cookie until it expires; this check is what makes their next request a 403.
- **Device ownership.** A device may only upload under its own id, and only its owner may fetch
  its envelopes.
- **Signatures.** Every uploaded object is Ed25519-verified against the device's registered
  public key *before* it reaches R2. A stolen session cookie cannot write forged history.
- **Epoch currency.** Objects not encrypted under the current epoch are rejected. This closes
  the window after a rotation: a revoked device still holding epoch 4 cannot keep writing into
  the family's timeline.
- **Object key grammar.** Client-supplied keys are validated against a strict regex before
  touching R2. Without it, `..` segments or another family's prefix would turn the upload
  endpoint into a cross-tenant write.
- **Size limits and rate limits.**

None of these protect confidentiality — the cryptography does that. They protect *integrity and
availability*, which the cryptography does not.

---

## 8. Recovery

The server holds no key material, so there is nobody to ask for a reset. The user must hold a
secret themselves, offline, from the moment they join.

The **Account Recovery Key** is 256 random bits, rendered as Crockford base32 with a truncated
SHA-256 checksum. It behaves as a virtual device: every epoch is wrapped to its derived X25519
key alongside the real devices, so recovery is an ordinary unwrap rather than a special
server-side path. The server cannot distinguish it from a phone.

Crockford rather than BIP-39 because a 2048-word list costs ~13 KB on a page whose entire
JavaScript budget is 8 KB, and Crockford already excludes I, L, O and U, folds case, and treats
1/I and 0/O as equivalent on input — which covers the realistic transcription errors. Swapping
in BIP-39 changes one file.

**If the user loses every device and the recovery key, the data is gone.** That is the cost of
the guarantee in §1, and it should be said plainly during onboarding rather than discovered
later.

---

## 9. Browser and platform limits

**A web page cannot track location in the background on iOS.** Safari suspends timers and
`watchPosition` the moment the tab is not frontmost. There is no Background Geolocation API, no
significant-location-change registration, and no background fetch that helps. Android Chrome is
better but throttles hard and is killed freely under memory pressure.

This is a platform constraint. No JavaScript works around it, and any web app claiming reliable
background location is either wrong or relies on the user keeping a tab frontmost.

What the web client honestly provides: foreground tracking while the tab is visible, and an
explicit "share my location now" action.

The wire format is platform-neutral so a native app — which *can* register for
significant-location-change events and background updates — produces byte-identical blobs
against the same API with no server change. A native client needs to implement:

- `src/shared/vault-format.ts` — the `VKE1` and `VLB1` binary formats, padding, object keys
- X25519 / Ed25519 / AES-256-GCM / HKDF-SHA256, with the `KDF_LABELS` strings verbatim
- the enrolment and sync endpoints in `src/server/routes/vault.ts`

---

## 10. Known gaps

Listed rather than omitted.

- **No cover traffic.** §6. The timing channel is open.
- **No out-of-band device verification.** A member cannot currently compare a safety number
  with another member to confirm the server did not substitute a device key. The signature
  check catches a *substituted epoch key*; a fabricated *device* added to the roster by a
  malicious server would not be caught without this. This is the most significant remaining
  gap and should be implemented before the system is relied upon.
- **No key transparency log.** Would make roster tampering detectable after the fact.
- **Invitations are bearer codes.** Single-use and expiring, but anyone who intercepts one in
  transit can join. Send them over a channel you already trust.
- **Retention sweeps are not scheduled.** `retention_days` is stored and enforced on read paths
  but there is no cron deleting expired buckets yet.
