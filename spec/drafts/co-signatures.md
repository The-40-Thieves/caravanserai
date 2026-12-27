# Co-signatures

Status: **draft**, not part of [version 1](../v1.md). No host makes, stores or checks a co-signature, and no released format exists. Everything here may change.

## Why

A receipt chain (section 8 of the spec) proves what a home committed, up to the last receipt a reader holds. It does not prove that this is the last one: a home can leave out its newest receipts, and nothing in version 1 detects that. A second party that regularly signs the head of the chain would limit how much can be left out.

## Format

A co-signer attests a chain head after commit. A co-signature is kept outside the chain and never changes a receipt:

```json
{
  "v": 1,
  "board": "01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
  "seq": 1042,
  "head": "sha256:...",
  "key": "ed25519:...",
  "anchor": "git:ledger@3f9c...",
  "sig": "..."
}
```

| Member | Rule |
| -- | -- |
| `v` | The version of this format, not of the envelope. |
| `head` | The receipt hash at `seq` (section 8.2 of the spec). |
| `key` | The co-signer's key. A reader must already trust it: a key named only here proves nothing. It is never the board key. |
| `anchor` | Optional and free-form: where the co-signer also recorded the head. |
| `sig` | Ed25519 by `key` over `"caravanserai/1 cosign\n"` followed by the canonical bytes of the co-signature without `sig`. `anchor`, when present, is signed. |

The shape is in [`cosignature.schema.json`](cosignature.schema.json).

A co-signer must not sign a head that conflicts with one it has already signed: another `head` for the same `board` and `seq`, or a chain that does not contain the earlier head.

## What it would show

A co-signature over the head at `seq` `n`, verified against a co-signer's key the reader trusts, covers every receipt up to `n`. A chain that ends before `n`, or has another receipt there, is then known to be cut or forked.

It would not cover receipts after the newest co-signed head, and it would show nothing to a reader who never gets the co-signature.

## Open questions

- How often a head is co-signed.
- How a co-signer gets the chain. No tool reads receipts by `seq` today.
- Where co-signatures are kept, and how a reader gets the newest one from someone other than the home.
- What an anchor looks like, and how a reader checks it.
- How a reader comes to trust a co-signer's key.
