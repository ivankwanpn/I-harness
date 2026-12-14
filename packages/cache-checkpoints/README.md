# Cache checkpoints

`@ih-neo/cache-checkpoints` stores one encrypted baseline per series and derives a separate per-series HMAC key. It requires Node.js 24 or newer and loads a native binding on Windows only.

```js
import { createCheckpointVault } from '@ih-neo/cache-checkpoints'

// Hold the host's native storage lease for the affected generation.
const vault = createCheckpointVault({ directory, scope })
try {
  await vault.provision(generation)
  const hmacKey = await vault.seriesKey(generation, series)
  try {
    await vault.replace(generation, series, baselineBytes)
    const baseline = await vault.read(generation, series)
    // Use the baseline and hmacKey in the caller.
  } finally {
    hmacKey.fill(0)
  }
} finally {
  vault.close()
}
```

`scope`, `generation`, and `series` are opaque strings of exactly 64 lowercase hexadecimal characters. `directory` is a dedicated local vault path. Relative paths resolve against the working directory when the vault is created. Explicit provisioning creates missing directories.

| Method | Behavior |
| --- | --- |
| `provision(generation)` | Creates a random 256-bit generation secret. Repeating the call verifies the existing key. An existing generation with a missing or invalid key is refused. |
| `seriesKey(generation, series)` | Returns a fresh caller-owned 32-byte HMAC key derived from the generation secret and the complete series identity. |
| `read(generation, series)` | Returns authenticated bytes or `undefined` for a missing series in a valid generation. An empty baseline returns a zero-length byte array. |
| `replace(generation, series, bytes)` | Snapshots the supplied byte view and atomically publishes an encrypted replacement. |
| `discard(generation)` | Unlinks the verified generation key first, then deletes only regular, singly linked series files that authenticate for that generation and their own names. If the existing generation directory verifies and the key is already absent, it succeeds and leaves any remaining files untouched. |
| `close()` | Synchronously closes this instance. Pending calls recheck closure before using a key or publishing a write. A filesystem mutation already submitted can finish. |

Storage, validation, authentication, and protector failures surface as `ERR_CHECKPOINT_VAULT` with the message `Checkpoint vault unavailable`. Construction errors throw synchronously. The five storage methods reject asynchronously. Use a new generation ID for rotation. A provisioning attempt interrupted after creating its generation directory can consume that ID.

## Protection and storage contract

Each generation carries one versioned key file. Each series record holds a format marker, a random 96-bit IV, a 128-bit GCM tag, and AES-256-GCM ciphertext. Fixed-width scope, generation, and series fields are authenticated. The encryption key and the exported HMAC key use different HMAC-SHA-256 derivation domains. The vault stores no baseline plaintext, baseline digests, or series history.

The vault reads and validates the key file from disk on every operation that uses an existing generation. Each instance can retain one unwrapped secret for a DPAPI or host-protected key. A cache hit requires matching file identity, metadata, exact key file bytes, scope, and generation. The vault clears the retained secret on eviction, validation failure, discard, or close. Unix keys protected only by filesystem permissions are read directly each time.

On Windows, the default uses [current-user DPAPI](https://learn.microsoft.com/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) through the [native binding](https://github.com/primno/dpapi). A Windows x64 or arm64 Node process with a usable user profile is required. The key file format and per-generation entropy are unchanged. A dedicated Node helper handles one operation over private pipes. The host waits for it to exit before accepting the result. JavaScript buffers are cleared. Native temporary memory belongs to the helper process and the binding controls its release. The vault rejects unavailable native protection without falling back to plaintext.

On Unix, the default stores the raw generation secret inside a user-owned `0600` key file under user-owned `0700` vault, scope, and generation directories. Directories above the vault must be owned by the current user or root. Writable ancestor directories require the sticky bit. This is filesystem-permission protection. It offers no hardware or OS keychain isolation.

A host may supply a trusted protector with `protect(secret, { scope, generation })` and `unprotect(wrapped, { scope, generation })`. Both methods may return a `Uint8Array` or a promise of one. `protect` receives 32 bytes and must produce an authenticated wrapper of at most 16 KiB. `unprotect` must recover exactly 32 bytes. Treat inputs as borrowed and outputs as transferred to the vault. The vault verifies a round trip before publication. Use the same protector on subsequent opens. Protector failures fail closed with no fallback. The host is responsible for the cryptographic strength and resource bounds of its adapter.

## Host lease and limitations

The caller must serialize conflicting operations across instances and processes using its native storage lease. Hold it for each affected generation through completion of the call, including across asynchronous protector work. Include conflicting ancestor initialization, removal, and migration in the same coordination scheme. The package does identity and ownership checks where the platform exposes them and uses exclusive staging, atomic link publication for new files, and same-directory rename for replacement. Node's path-based filesystem API leaves a race between pathname checks and filesystem calls against a process that bypasses the host lease. Keep the vault in a location controlled by the application and its OS user.

Anyone with the same OS-user access can read Unix key files or invoke current-user DPAPI. Processes with elevated access can also recover data. Names, lengths, and timestamps remain visible to anyone who can list the directory. The vault does not protect against rollback from backups, file copies, filesystem snapshots, or malicious code running under the same account. Deleting or restoring whole generation directories can remove or roll back retirement records. The host should keep retired IDs out of its active-generation state.

Atomic publication governs visibility on a supported filesystem. Power-loss durability and secure physical erasure depend on the filesystem and storage device. Process termination during publication can leave a staging file, and interruption after key unlink can leave ciphertext. The generation directory records retirement. A retry can acknowledge key erasure if that directory still verifies. It leaves all leftovers in place because they can no longer be authenticated. A missing or unverifiable directory or an invalid key that is still present causes an error. Physical copies in staging remnants, journals, snapshots, or backups may outlive logical deletion.

## Tests

Run `npm install` and `npm test` from an independent copy of this package. In Neo, run `npm test -- packages/cache-checkpoints` from the root. The fixtures are synthetic and the platform tests use the native Windows DPAPI or Unix filesystem implementation. Set `CHECKPOINT_TEST_TMPDIR` to an existing directory on the target filesystem to choose where temporary vaults are created.
