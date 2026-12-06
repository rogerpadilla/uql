# Type helpers

The utility types in `packages/orm/src/type/utility.ts` that take a choice of design: why `Except` replaces `Omit`, why `IsMany` is the test for an entity property holding many values, and how `MergedMembers` reads a union.

## `Except` over `Omit`

`Except<T, K extends keyof T>` is the key-checked form of `Omit`.

- **Typos are caught**: `Omit<T, K>` takes any string as `K`, so `Omit<Post, 'titl'>` compiles and drops nothing. `Except` requires `K extends keyof T`, so the misspelling is an error where it is written.
- **Unions distribute**: `Omit` computes `keyof (A | B)`, the common keys, then picks from that flat set, so `Omit<A | B, 'x'>` loses every key unique to one arm. `Except` is a homomorphic mapped type, which TypeScript distributes over unions: `Except<A | B, 'x'>` is `Except<A, 'x'> | Except<B, 'x'>`.
- **Index signatures and modifiers survive**: `Pick` over a computed key set drops them, `Except` keeps them.

`except.test-d.ts` pins each of these.

## `IsMany`

`IsMany<V>` answers whether a property holds many values: a to-many relation, a scalar array, a vector. Every entity property test goes through it, because a hand-written check gets some part of that wrong without any error. A JSON payload's own arrays are read directly by `DeepJsonKeys` and `MemberPathValue` in `entity.ts`, which step into them, and skipped by `MergedMembers`. `isMany.test-d.ts` has one case per part, and each case says what it is load-bearing for.

## `MergedMembers`

`MergedMembers<T>` reads a union's object members as one object: each key any member has, holding the union of what the members having it hold there. `keyof (A | B)` and `(A | B)[K]` keep only the keys every member shares, so a discriminated union's own keys would be lost; scalar and array members hold no keys. A JSON payload is read through it wherever a mapped type needs one key set: `$elemMatch`, `$push`, `$pull`, `$addToSet` and index refs. Dot-paths (`DeepJsonKeys`, `MemberPathValue`) build a union of strings, so they distribute over the members instead. `jsonPath.test-d.ts` pins both.
