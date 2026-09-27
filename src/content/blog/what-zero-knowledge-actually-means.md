---
title: What “zero knowledge” actually means when you store location data
summary: Most products that claim end-to-end encryption hold the keys. Here is the distinction that matters, and the honest list of what encryption cannot save you from.
published: 2026-09-05
tags: [security, cryptography, privacy]
---

"Zero knowledge" has become a marketing term. It usually means the vendor encrypts your data
before writing it to disk, using a key the vendor also holds, and would hand over on receipt of a
subpoena or a sufficiently motivated intruder. That is encryption at rest. It is worth having. It
is not what the words say.

I have been building a family location sharing app — the Life360 shape, a map of where everyone
is — and location history is about the most sensitive data a normal person generates. Where you
sleep, where your children go to school, which building you visited on a Tuesday afternoon. So
the distinction stopped being pedantic and became the whole design.

## Four claims that get conflated

**Encryption at rest** means the storage medium holds ciphertext. It protects against someone
stealing the disk. It protects against nothing else, because the service decrypts on every read.

**End-to-end encryption** means the plaintext exists only on the endpoints. The intermediary
relays ciphertext. This is a claim about the *transport*, and says nothing about who holds the
keys at rest.

**Zero-knowledge storage** means the storage provider cannot decrypt what it holds, because it
has never possessed the key material and has no mechanism by which to obtain it. This is the
strong claim, and the test for it is blunt: *if a court ordered the operator to produce the
plaintext, could they comply?* If the honest answer involves "we would push an update that
captures the key", the claim is about policy, not architecture.

**Metadata privacy** is separate from all three, and is where most systems that get the
cryptography right still leak. More on this below.

## The test I use

Write down the operator's total knowledge as a list. Not what they promise not to look at — what
they are capable of looking at.

For the location vault, that list is:

- an opaque family identifier
- an opaque device identifier per upload
- object sizes, rounded up to one of seven fixed buckets
- upload timestamps
- the requesting IP address
- who is a member of which family, and when that changed

And that is the complete list. There is no entry for "coordinates", not because of a policy
decision, but because no code path exists that could produce one. The Worker receives bytes it
cannot decrypt, checks a signature against a public key, validates the object key against a
regex, and writes to R2.

If you cannot write that list for a system, the system does not have a threat model — it has a
privacy policy.

## The metadata is not nothing

Look at that list again. Upload timestamps, per device, in hour-granularity buckets, with sizes.

An operator who watches that stream learns when each device is active. Devices that consistently
go quiet between 23:00 and 07:00 tell you a sleep schedule and, across family members, roughly
where the household is in the world. A device that suddenly starts uploading at triple the normal
rate is probably in a car.

None of that requires breaking AES. It is why padding to fixed size buckets is in the design
rather than being an optimisation — without it, batch size correlates with movement, and movement
is most of what you were trying to hide.

This is the part of the problem I have not fully solved, and I would rather say so than imply the
ciphertext handles it. Fixed-interval uploads with cover traffic would close most of the gap, at
a real cost in battery. That trade-off is unresolved.

## What removing a family member does, exactly

This is the question that separates designs that thought about it from designs that did not.

Location data is encrypted under a per-family *epoch key*. Each member device holds a copy,
wrapped to its own X25519 public key. Removing someone mints a new epoch: a fresh random key,
wrapped only to the remaining devices, uploaded as new envelopes.

So:

**Future data — genuinely inaccessible.** Everything uploaded after the rotation is encrypted
under a key the removed device never receives. The server does not enforce this; it *cannot*
grant access it does not have. Even a fully compromised Cloudflare account cannot re-admit them.

**Historical data — they keep what they already had.** This is the part products lie about. A
member who was present during epoch 4 had the epoch 4 key on their device. If they retained it —
and you have no way to know whether they did — every epoch 4 blob remains readable to them,
forever. Deleting the ciphertext from R2 helps only if they did not already download it.

There is no cryptographic fix. "Revoke access to data someone already decrypted" is not a
solvable problem; it is a category error, the same one DRM makes. What you *can* do is bound the
exposure in advance: rotate epochs on a schedule, not just on membership change, and have clients
erase old epoch keys past a retention window. Then a departing member's window is bounded by
policy chosen before they left, rather than by their goodwill afterwards.

I write this down in the product UI, not just the docs. A user deciding whether to share their
location deserves to know that leaving a family is not the same as unsharing their history.

## What none of this protects against

A compromised device. If malware is running as you, on your unlocked phone, it sees your screen
and your decrypted data. Every guarantee here assumes the endpoint is honest. Anyone claiming
otherwise is selling something.

Device identity keys are non-extractable — generated in the browser with `extractable: false`, so
script on the origin can use them but cannot copy them. That is a meaningful reduction: an XSS
becomes a temporary capability rather than a permanent key theft. It is not device integrity, and
it does not pretend to be.

## Why bother, then

Because the threats are not equally likely. A targeted attacker with code execution on your phone
is rare and, if they exist, you have larger problems. A database breach, an over-broad legal
request, a misconfigured bucket, an insider — these are the routine ways location history
actually escapes, and they all share a property: the attacker gets the storage, not the endpoint.

Zero-knowledge storage is precisely the defence against that class. It is not a universal
guarantee. It is a specific, checkable claim about what the operator can be compelled to produce,
and its value comes entirely from being narrow enough to verify.
