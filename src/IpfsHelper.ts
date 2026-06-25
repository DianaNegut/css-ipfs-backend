import type { StatsBase } from 'node:fs';
import { Readable } from 'node:stream';
import { getLoggerFor } from '@solid/community-server';
import type { SystemError } from '@solid/community-server';

/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Helper class to interact with IPFS using the Mutable File System (MFS).
 * Connects to an external IPFS node (Kubo) via the HTTP API.
 * Optionally supports private IPFS networks (the node itself must be configured
 * with the matching swarm key).
 */
export class IpfsHelper {
  protected readonly logger = getLoggerFor(this);
  private client: any;
  private readonly url: string;
  private readonly privateNetwork: boolean;
  private initPromise: Promise<void> | null = null;

  public constructor(options?: { url?: string; swarmKey?: string; privateNetwork?: boolean }) {
    this.url = options?.url ?? 'http://127.0.0.1:5001';
    this.privateNetwork = options?.privateNetwork ?? false;

    if (this.privateNetwork) {
      this.logger.info(`Connecting to IPFS node at ${this.url} (PRIVATE NETWORK)`);
    } else {
      this.logger.info(`Connecting to IPFS node at ${this.url}`);
    }
  }

  private async initClient(): Promise<void> {
    if (this.client) {
      return;
    }

    try {
      // Dynamic import for the ESM-only ipfs-http-client module.
      const { create } = await import('ipfs-http-client');

      this.logger.info('Connecting to IPFS HTTP API...');
      this.client = create({ url: this.url });

      // Test connection and get node info
      try {
        const id = await this.client.id();
        this.logger.info(`Connected to IPFS node`);
        this.logger.info(`Peer ID: ${id.id}`);
      } catch (idError: any) {
        // If id() fails due to protocol parsing (e.g. webrtc-direct), test with version instead.
        if (idError.message?.includes('no protocol with name')) {
          this.logger.warn('Unable to parse peer addresses (incompatible protocols), but connection is working');
          const version = await this.client.version();
          this.logger.info(`Connected to IPFS node (version: ${version.version})`);
        } else {
          throw idError;
        }
      }

      if (this.privateNetwork) {
        this.logger.info('Running in PRIVATE NETWORK mode');
      }

      // Initialize root directory in MFS
      await this.initializeRootDirectory();
    } catch (error: unknown) {
      this.logger.error(`Failed to connect to IPFS node at ${this.url}: ${error}`);
      this.logger.error('Make sure the Kubo (IPFS) daemon is running: ipfs daemon');
      throw error;
    }
  }

  /**
   * Initialize the root directory structure in IPFS MFS.
   */
  private async initializeRootDirectory(): Promise<void> {
    try {
      // Check if root exists
      try {
        await this.client.files.stat('/');
        this.logger.debug('IPFS MFS root already exists');
      } catch {
        this.logger.debug('IPFS MFS root verified');
      }

      // Ensure the /.data directory exists for the server
      try {
        await this.client.files.stat('/.data');
        this.logger.debug('IPFS MFS /.data directory already exists');
      } catch {
        this.logger.info('Creating IPFS MFS /.data directory');
        await this.client.files.mkdir('/.data', { parents: true });
      }
    } catch (error: unknown) {
      this.logger.warn(`Could not initialize root directory: ${error}`);
      // Do not throw — this is not critical, directories will be created on demand.
    }
  }

  private async ensureClient(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initClient();
    }
    await this.initPromise;
  }

  private async mfs(): Promise<any> {
    await this.ensureClient();
    return this.client.files;
  }

  /**
   * Write data to a file in the IPFS network and MFS.
   *
   * Flow:
   * 1. Add content to the IPFS network (makes it available P2P).
   * 2. Pin the CID locally (ensures it stays available).
   * 3. Copy it to the MFS path (for filesystem-like organization).
   */
  public async write(file: { path: string; content: Readable }): Promise<void> {
    this.logger.info(`IPFS write: ${file.path}`);
    await this.ensureClient();

    try {
      // Step 1: Add content to the IPFS network.
      this.logger.debug(`  Adding to IPFS network...`);
      const addResult = await this.client.add(file.content, {
        pin: true,
        cidVersion: 1,
        wrapWithDirectory: false,
      });

      const cid = addResult.cid.toString();
      this.logger.info(`  Added to IPFS network: ${cid}`);

      // Step 2: Copy from the IPFS network to the MFS path.
      this.logger.debug(`  Copying to MFS: ${file.path}`);
      const mfs = await this.mfs();

      // Remove existing file if present (to overwrite).
      try {
        await mfs.rm(file.path);
      } catch (error: any) {
        if (error.code !== 'ERR_NOT_FOUND' && !error.message?.includes('does not exist')) {
          throw error;
        }
      }

      // Copy from IPFS to MFS.
      await mfs.cp(`/ipfs/${cid}`, file.path, { parents: true });
      this.logger.info(`  File ready: ${file.path} (${cid})`);
    } catch (error: any) {
      this.logger.error(`IPFS write failed for ${file.path}: ${error.message}`);
      throw error;
    }
  }

  /**
   * Read data from a file in IPFS MFS.
   */
  public async read(path: string): Promise<Readable> {
    this.logger.debug(`Reading from IPFS: ${path}`);
    const mfs = await this.mfs();
    return Readable.from(mfs.read(path));
  }

  /**
   * Get file/directory statistics.
   */
  public async lstat(path: string): Promise<IpfsStats> {
    this.logger.debug(`IPFS lstat: ${path}`);
    try {
      const mfs = await this.mfs();
      const stats = await mfs.stat(path);

      return {
        isDirectory: (): boolean => stats.type === 'directory',
        isFile: (): boolean => stats.type === 'file',
        isBlockDevice: (): boolean => false,
        isCharacterDevice: (): boolean => false,
        isSymbolicLink: (): boolean => false,
        isFIFO: (): boolean => false,
        isSocket: (): boolean => false,
        dev: 0,
        ino: 0,
        mode: stats.mode ?? 0,
        nlink: 1,
        uid: 0,
        gid: 0,
        rdev: 0,
        size: stats.size,
        blksize: 0,
        blocks: 0,
        atimeMs: stats.mtime?.secs ? stats.mtime.secs * 1000 : Date.now(),
        mtimeMs: stats.mtime?.secs ? stats.mtime.secs * 1000 : Date.now(),
        ctimeMs: stats.mtime?.secs ? stats.mtime.secs * 1000 : Date.now(),
        birthtimeMs: stats.mtime?.secs ? stats.mtime.secs * 1000 : Date.now(),
        atime: stats.mtime?.secs ? new Date(stats.mtime.secs * 1000) : new Date(),
        mtime: stats.mtime?.secs ? new Date(stats.mtime.secs * 1000) : new Date(),
        ctime: stats.mtime?.secs ? new Date(stats.mtime.secs * 1000) : new Date(),
        birthtime: stats.mtime?.secs ? new Date(stats.mtime.secs * 1000) : new Date(),
        cid: stats.cid,
      };
    } catch (error: unknown) {
      const errorCode = (error as any).code;
      const errorMessage = (error as any).message ?? '';
      if (errorCode === 'ERR_NOT_FOUND' || errorMessage.includes('file does not exist') || errorMessage.includes('does not exist')) {
        const sysError: SystemError = {
          ...(error as SystemError),
          code: 'ENOENT',
          syscall: 'stat',
          errno: -2,
          path,
        };
        throw sysError;
      }
      throw error;
    }
  }

  /**
   * Create a directory in IPFS MFS.
   */
  public async mkdir(path: string): Promise<void> {
    this.logger.debug(`IPFS mkdir: ${path}`);
    try {
      const mfs = await this.mfs();
      await mfs.mkdir(path, { parents: true });
      this.logger.debug(`Created directory: ${path}`);
    } catch (error: unknown) {
      const errorCode = (error as any).code;
      const errorMessage = (error as any).message ?? '';
      if (errorCode === 'ERR_LOCK_EXISTS' || errorMessage.includes('already exists')) {
        const sysError: SystemError = {
          ...(error as SystemError),
          code: 'EEXIST',
          syscall: 'mkdir',
          errno: -17,
          path,
        };
        throw sysError;
      }
      throw error;
    }
  }

  /**
   * List directory contents.
   */
  public async readdir(path: string): Promise<string[]> {
    this.logger.debug(`Reading directory: ${path}`);
    const mfs = await this.mfs();
    const entries: string[] = [];

    try {
      for await (const entry of mfs.ls(path)) {
        entries.push(entry.name);
      }
    } catch (error: unknown) {
      const errorCode = (error as any).code;
      const errorMessage = (error as any).message ?? '';
      if (errorCode === 'ERR_NOT_FOUND' || errorMessage.includes('file does not exist') || errorMessage.includes('does not exist')) {
        const sysError: SystemError = {
          ...(error as SystemError),
          code: 'ENOENT',
          syscall: 'readdir',
          errno: -2,
          path,
        };
        throw sysError;
      }
      throw error;
    }

    return entries;
  }

  /**
   * Remove a directory (recursively).
   */
  public async rmdir(path: string): Promise<void> {
    this.logger.debug(`Removing directory: ${path}`);
    const mfs = await this.mfs();
    try {
      await mfs.rm(path, { recursive: true });
    } catch (error: unknown) {
      const errorCode = (error as any).code;
      const errorMessage = (error as any).message ?? '';
      if (errorCode === 'ERR_NOT_FOUND' || errorMessage.includes('file does not exist') || errorMessage.includes('does not exist')) {
        const sysError: SystemError = {
          ...(error as SystemError),
          code: 'ENOENT',
          syscall: 'rmdir',
          errno: -2,
          path,
        };
        throw sysError;
      }
      throw error;
    }
  }

  /**
   * Remove a file.
   */
  public async unlink(path: string): Promise<void> {
    this.logger.debug(`Unlinking file: ${path}`);
    const mfs = await this.mfs();
    try {
      await mfs.rm(path);
    } catch (error: unknown) {
      const errorCode = (error as any).code;
      const errorMessage = (error as any).message ?? '';
      if (errorCode === 'ERR_NOT_FOUND' || errorMessage.includes('file does not exist') || errorMessage.includes('does not exist')) {
        const sysError: SystemError = {
          ...(error as SystemError),
          code: 'ENOENT',
          syscall: 'unlink',
          errno: -2,
          path,
        };
        throw sysError;
      }
      throw error;
    }
  }

  /**
   * Add content to the IPFS network WITHOUT copying it to MFS.
   * Used for user content: the blocks are pinned locally and only a CID is returned,
   * so a tiny pointer can be stored in MFS instead of the full payload.
   * Returns the CID string of the added content.
   */
  public async addContent(content: Readable): Promise<string> {
    await this.ensureClient();
    this.logger.info('Adding content to IPFS network...');
    // Add WITHOUT implicit pin first — older ipfs-http-client versions silently drop
    // the pin:true option for dag-pb (chunked) CIDv1 content.
    const addResult = await this.client.add(content, {
      pin: false,
      cidVersion: 1,
      wrapWithDirectory: false,
    });
    const cid = addResult.cid.toString();

    // Explicitly pin via client.pin.add() which is more reliable than pin:true in add().
    try {
      await this.client.pin.add(addResult.cid);
      this.logger.info(`Added & pinned: ${cid}`);
    } catch (pinErr: any) {
      this.logger.warn(`pin.add() failed for ${cid}: ${pinErr.message}`);
      this.logger.warn(`    Content is in the blockstore but unprotected against the next repo gc`);
    }

    return cid;
  }

  /**
   * Stream content by CID from the IPFS network.
   * If pinned locally, blocks are served from the local store; otherwise fetched from peers.
   */
  public async cat(cid: string): Promise<Readable> {
    await this.ensureClient();
    this.logger.debug(`Streaming CID from IPFS network: ${cid}`);
    return Readable.from(this.client.cat(cid));
  }

  /**
   * Check if an MFS path exists without throwing on ENOENT.
   */
  public async exists(path: string): Promise<boolean> {
    try {
      await this.lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stop/close the IPFS client.
   */
  public async stop(): Promise<void> {
    this.logger.info('Disconnecting from IPFS node');
    if (this.client) {
      // The HTTP client does not need explicit cleanup.
      this.client = null;
      this.initPromise = null;
    }
  }
}

/**
 * Extended stats interface that includes the IPFS CID.
 */
export interface IpfsStats extends StatsBase<number> {
  cid: any;
}
