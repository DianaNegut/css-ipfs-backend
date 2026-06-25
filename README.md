# css-ipfs-backend

An **IPFS storage backend for the [Community Solid Server](https://github.com/CommunitySolidServer/CommunitySolidServer) (CSS) v7**.

It is a drop-in `DataAccessor` component that stores Solid pod data on a
[Kubo](https://github.com/ipfs/kubo) (go-IPFS) node through its HTTP API and
Mutable File System (MFS), instead of the local filesystem. It is injected
through the standard [Components.js](https://componentsjs.readthedocs.io/)
dependency injection system, so **no fork or source change of CSS is required** —
you install it next to CSS and point a config at it.

Developed as part of a bachelor's thesis at the Military Technical Academy, Bucharest.

---

## What it does

Every pod resource is stored in IPFS MFS — a virtual, mutable filesystem layer on
top of the content-addressed IPFS network. Each file gets a stable CID (content
hash), which is exposed on the resource's RDF metadata as
`http://ipfs.io/ns/ipfs#cid` (`ipfs://<cid>`), making every resource independently
verifiable and retrievable from any IPFS peer.

CSS identity/account data (accounts, sessions, OIDC state) keeps using the default
CSS key-value storage; only pod resource data is moved to IPFS.

```
Solid client (browser / app)
        │  HTTP (Solid Protocol)
        ▼
CommunitySolidServer v7  (unmodified, from npm)
        │
        ├── IpfsDataAccessor       ← replaces FileDataAccessor
        │       └── IpfsHelper ──► Kubo daemon (http://127.0.0.1:5001)
        │                                └── IPFS MFS (virtual filesystem)
        │
        └── IpfsExtensionBasedMapper
                └── reads directory listings from IPFS MFS instead of local disk
```

---

## Prerequisites

- **Node.js** 18, 20 or 22.
- **[Kubo](https://docs.ipfs.tech/install/command-line/) (go-IPFS)** v0.20+, running as a local daemon:
  ```bash
  ipfs daemon
  ```
  The HTTP API must be reachable at `http://127.0.0.1:5001` (the default).

---

## Install & run

```bash
npm install
npm run build      # compiles TypeScript and generates the Components.js descriptions
npm start          # = community-solid-server -c config/ipfs.json -m . -f .data
```

The server starts on `http://localhost:3000/`. Pod data is written to IPFS MFS
under `/.data/`.

> The `-f .data` flag sets the file root so MFS paths are laid out cleanly under
> `/.data/...`. It is already included in the `start` script.

To verify, after creating a pod named `diana` you can inspect the MFS tree:

```bash
ipfs files ls /.data/diana
# .acl  .meta  README$.markdown  README.acl  profile
```

---

## Added source files

### `src/IpfsHelper.ts`

A thin wrapper around `ipfs-http-client` that exposes a filesystem-like API over
IPFS MFS:

| Method | Description |
|--------|-------------|
| `write(file)` | Adds content to the IPFS network, pins it, and copies it into MFS at the given path |
| `read(path)` | Returns a `Readable` stream of an MFS file's content |
| `lstat(path)` | Returns `IpfsStats` (compatible with `fs.Stats`); maps IPFS errors to POSIX `ENOENT`/`EEXIST` |
| `mkdir(path)` | Creates a directory (and parents) in MFS |
| `readdir(path)` | Lists entries in an MFS directory |
| `unlink(path)` | Removes a file from MFS |
| `rmdir(path)` | Recursively removes a directory from MFS |
| `addContent(stream)` | Adds content to IPFS **without** creating an MFS entry; returns the CID |
| `cat(cid)` | Streams content by CID from the IPFS network |
| `exists(path)` | Returns `true`/`false` for an MFS path without throwing |

On first use it connects to the Kubo HTTP API, logs the peer ID, and ensures the
`/.data` root directory exists in MFS.

```ts
new IpfsHelper({ url?: string, privateNetwork?: boolean })
// url defaults to 'http://127.0.0.1:5001'
```

### `src/IpfsDataAccessor.ts`

Implements the CSS `DataAccessor` interface using `IpfsHelper`. It is the IPFS
equivalent of the built-in `FileDataAccessor`.

**System files vs user content.** `isSystemFile()` decides how a write is handled:

| File type | Stored as |
|-----------|-----------|
| `*.acl`, `*.acr` | written directly to MFS |
| `/profile/*.ttl` (WebID) | written directly to MFS |
| `*README$.*` | written directly to MFS |
| `/.internal/**` (CSS locks/setup) | written directly to MFS |
| everything else (user content) | IPFS blocks + a small `.ipfs-ptr` pointer in MFS |

**Pointer files (`.ipfs-ptr`).** User content is not duplicated in bulk inside
MFS. Instead the bytes are added to IPFS to obtain a CID, and a tiny JSON pointer
is written to MFS at `<path>.ipfs-ptr`:

```json
{ "type": "ipfs-pointer", "cid": "bafkrei…", "size": 12345, "contentType": "application/pdf" }
```

On read, if a pointer exists the content is streamed from the IPFS network by CID.

### `src/IpfsExtensionBasedMapper.ts`

Extends the built-in `ExtensionBasedMapper` and overrides `mapUrlToDocumentPath`
so that the `$`-extension content-type resolution (e.g. resolving `card` to
`card$.ttl`) lists directories from **IPFS MFS** instead of the local disk. It is
written to work against an **unmodified** CSS — it does not depend on any internal
change to the upstream mapper.

---

## Configuration

Three config files wire everything up through Components.js:

| File | Role |
|------|------|
| `config/ipfs.json` | Main runnable config: imports the CSS defaults, swaps in the IPFS backend and mapper |
| `config/storage/backend/ipfs.json` | Instantiates `IpfsHelper`, `IpfsDataAccessor`, and the `DataAccessorBasedStore` |
| `config/util/identifiers/ipfs-suffix.json` | Sets `IpfsExtensionBasedMapper` as the file identifier mapper |

To connect to a private IPFS network, set `"privateNetwork": true` on the
`IpfsHelper` entry in `config/storage/backend/ipfs.json` (the Kubo node itself must
be configured with the matching swarm key).

---

## Verified on

| | |
|---|---|
| CSS version | 7.x (`@solid/community-server` ^7.0.3) |
| Kubo version | 0.32.0 |
| Node.js | 22.x |
| OS | Windows 10, Linux |

Verified end-to-end: server boots and connects to Kubo, account/pod creation
succeeds, pod resources (`.acl`, `.meta`, `README`, `profile/card$.ttl`) are stored
in IPFS MFS, and the WebID profile is read back correctly through the IPFS-aware
mapper.

---

## Limitations

- One Kubo node is expected to be reachable over the HTTP API; the helper connects
  lazily on first use.
- Private-network mode requires a pre-configured Kubo node with a matching swarm key.
- The CID is exposed as RDF response metadata (`http://ipfs.io/ns/ipfs#cid`), not as
  an HTTP header.

---

## License

[MIT](./LICENSE)
