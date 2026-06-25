import { Readable } from 'node:stream';
import type {
  DataAccessor,
  FileIdentifierMapper,
  Guarded,
  Representation,
  ResourceIdentifier,
  ResourceLink,
} from '@solid/community-server';
import {
  addResourceMetadata,
  CONTENT_TYPE_TERM,
  DC,
  getLoggerFor,
  guardStream,
  IANA,
  isContainerIdentifier,
  isContainerPath,
  isSystemError,
  joinFilePath,
  LDP,
  NotFoundHttpError,
  parseContentType,
  parseQuads,
  POSIX,
  RDF,
  RepresentationMetadata,
  serializeQuads,
  SOLID_META,
  toLiteral,
  toNamedTerm,
  updateModifiedDate,
  UnsupportedMediaTypeHttpError,
  XSD,
} from '@solid/community-server';
import type { IpfsHelper, IpfsStats } from './IpfsHelper';

const IPFS_CID_PREDICATE = 'http://ipfs.io/ns/ipfs#cid';
const POINTER_SUFFIX = '.ipfs-ptr';

interface IpfsPointer {
  type: string;
  cid: string;
  size: number;
  contentType: string;
}

/**
 * A {@link DataAccessor} that stores documents and containers in IPFS, using the
 * Mutable File System (MFS) of a Kubo node. Adapted from the built-in
 * `FileDataAccessor` so that all I/O goes through {@link IpfsHelper} instead of
 * the local filesystem.
 *
 * Pod system files (ACL/ACP, the WebID profile, the README and CSS internal
 * state) are written directly to MFS. All other (user content) files have their
 * blocks added to IPFS and only a small JSON pointer (`.ipfs-ptr`) is stored in
 * MFS; on read, the content is streamed back from the network by CID.
 */
export class IpfsDataAccessor implements DataAccessor {
  protected readonly logger = getLoggerFor(this);

  protected readonly resourceMapper: FileIdentifierMapper;
  protected readonly ipfsHelper: IpfsHelper;

  public constructor(resourceMapper: FileIdentifierMapper, ipfsHelper: IpfsHelper) {
    this.resourceMapper = resourceMapper;
    this.ipfsHelper = ipfsHelper;
  }

  /**
   * Ensures that the path starts with a leading slash as required by IPFS MFS.
   * Also removes Windows drive letters and the absolute prefix up to the `.data`
   * directory so the result is a clean IPFS-compatible path.
   *
   * @param path - The file path to normalize (can be an absolute Windows/Unix path).
   */
  private ensureLeadingSlash(path: string): string {
    // Remove Windows drive letter if present (C:/, D:/, etc.)
    let normalized = path.replace(/^[a-zA-Z]:[\\/]/u, '/');

    // Replace backslashes with forward slashes
    normalized = normalized.replace(/\\/gu, '/');

    // Extract the relative path starting at the `.data` directory.
    const dataMatch = normalized.match(/\/(\.data\d*)($|\/)/u);
    if (dataMatch) {
      const dataIndex = normalized.indexOf(dataMatch[1]);
      normalized = `/${normalized.substring(dataIndex)}`;
    } else if (!normalized.startsWith('/')) {
      normalized = `/${normalized}`;
    }

    // Collapse double slashes
    normalized = normalized.replace(/\/+/gu, '/');

    this.logger.debug(`Path normalized: ${path} -> ${normalized}`);
    return normalized;
  }

  /**
   * Only binary data can be directly stored as files so this will error on non-binary data.
   */
  public async canHandle(representation: Representation): Promise<void> {
    if (!representation.binary) {
      throw new UnsupportedMediaTypeHttpError('Only binary data is supported.');
    }
  }

  /**
   * Returns the data stream for the file corresponding to the resource.
   * For files stored as pointers, streams the content by CID from the IPFS network.
   * Throws a NotFoundHttpError if the input is a container.
   */
  public async getData(identifier: ResourceIdentifier): Promise<Guarded<Readable>> {
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);
    const normalPath = this.ensureLeadingSlash(link.filePath);
    const pointerPath = normalPath + POINTER_SUFFIX;

    // Check for the pointer FIRST — if the data file does not exist but the
    // pointer does, getStats would throw ENOENT incorrectly.
    if (await this.ipfsHelper.exists(pointerPath)) {
      const pointer = await this.readPointer(pointerPath);
      this.logger.debug(`getData: streaming CID ${pointer.cid} from IPFS network`);
      return guardStream(await this.ipfsHelper.cat(pointer.cid));
    }

    const stats = await this.getStats(normalPath);
    if (stats.isFile()) {
      // Legacy files written before the pointer mechanism existed may have the
      // pointer JSON stored directly as file content in MFS. Detect and resolve.
      const stream = await this.ipfsHelper.read(normalPath);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const raw = Buffer.concat(chunks as unknown as Uint8Array[]);
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as { type?: string; cid?: string };
        if (parsed.type === 'ipfs-pointer' && typeof parsed.cid === 'string') {
          this.logger.debug(`getData: legacy inline pointer at ${normalPath}, streaming CID ${parsed.cid}`);
          return guardStream(await this.ipfsHelper.cat(parsed.cid));
        }
      } catch {
        // Not JSON — serve the bytes as-is.
      }
      return guardStream(Readable.from(raw));
    }

    throw new NotFoundHttpError();
  }

  /**
   * Returns the corresponding metadata by reading the metadata file (if it exists)
   * and adding IPFS-specific metadata. Handles both regular files and pointers.
   */
  public async getMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata> {
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);

    if (isContainerIdentifier(identifier)) {
      try {
        const stats = await this.getStats(this.ensureLeadingSlash(link.filePath));
        return this.getDirectoryMetadata(link, stats);
      } catch (error: unknown) {
        if (isSystemError(error) && error.code === 'ENOENT') {
          this.logger.debug(`Creating directory in IPFS: ${link.filePath}`);
          await this.ipfsHelper.mkdir(this.ensureLeadingSlash(link.filePath));
          const stats = await this.getStats(this.ensureLeadingSlash(link.filePath));
          return this.getDirectoryMetadata(link, stats);
        }
        throw error;
      }
    }

    const normalPath = this.ensureLeadingSlash(link.filePath);
    const pointerPath = normalPath + POINTER_SUFFIX;

    // Pointer case: synthesise stats from the pointer JSON so that CSS reports the
    // correct size and the real content CID.
    if (await this.ipfsHelper.exists(pointerPath)) {
      const pointer = await this.readPointer(pointerPath);
      const ptrStats = await this.getStats(pointerPath);
      const virtualStats = Object.assign({}, ptrStats, {
        size: pointer.size,
        cid: { toString: (): string => pointer.cid },
      }) as IpfsStats;
      const meta = await this.getFileMetadata(link, virtualStats);
      // Restore the original content-type — ptrStats would report application/json otherwise.
      if (pointer.contentType) {
        meta.set(CONTENT_TYPE_TERM, pointer.contentType);
      }
      return meta;
    }

    const stats = await this.getStats(normalPath);
    if (stats.isFile()) {
      // Legacy files may have the pointer JSON stored directly as file content in MFS.
      try {
        const stream = await this.ipfsHelper.read(normalPath);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
        const parsed = JSON.parse(Buffer.concat(chunks as unknown as Uint8Array[]).toString('utf8')) as
          { type?: string; cid?: string; size?: number; contentType?: string };
        if (parsed.type === 'ipfs-pointer' && typeof parsed.cid === 'string') {
          const virtualStats = Object.assign({}, stats, {
            size: parsed.size ?? stats.size,
            cid: { toString: (): string => parsed.cid as string },
          }) as IpfsStats;
          const meta = await this.getFileMetadata(link, virtualStats);
          if (parsed.contentType) {
            meta.set(CONTENT_TYPE_TERM, parsed.contentType);
          }
          return meta;
        }
      } catch {
        // Not JSON — fall through.
      }
      return this.getFileMetadata(link, stats);
    }
    throw new NotFoundHttpError();
  }

  public async* getChildren(identifier: ResourceIdentifier): AsyncIterableIterator<RepresentationMetadata> {
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);
    yield* this.getChildMetadata(link);
  }

  /**
   * Returns true for pod system files that must always be served directly from the
   * CSS node and never go through the pointer mechanism.
   *
   * Patterns:
   *   - `*.acl`  — WAC access-control files
   *   - `*.acr`  — ACP access-control files
   *   - `/profile/*.ttl`  — WebID profile document
   *   - `*README$.*` — pod README
   *   - `/.internal/**` — CSS internal state (locks, setup, ...)
   */
  private isSystemFile(normalPath: string): boolean {
    if (normalPath.endsWith('.acl')) {
      return true;
    }
    if (normalPath.endsWith('.acr')) {
      return true;
    }
    if (normalPath.includes('/profile/') && normalPath.endsWith('.ttl')) {
      return true;
    }
    if (normalPath.includes('README$.')) {
      return true;
    }
    // CSS internal state files must never go through the pointer mechanism.
    if (normalPath.includes('/.internal/')) {
      return true;
    }
    return false;
  }

  /**
   * Writes the given data as a file (and potential metadata as an additional file).
   *
   * System files (see {@link isSystemFile}) are written directly to MFS. User
   * content files have their blocks added to IPFS and only a tiny JSON pointer
   * (`.ipfs-ptr`) is stored in MFS.
   */
  public async writeDocument(identifier: ResourceIdentifier, data: Guarded<Readable>, metadata: RepresentationMetadata):
  Promise<void> {
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false, metadata.contentType);

    // Check if we already have a corresponding file with a different extension.
    await this.verifyExistingExtension(link);

    const chunks: Buffer[] = [];
    for await (const chunk of data) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const buffer = Buffer.concat(chunks as unknown as Uint8Array[]);

    const normalPath = this.ensureLeadingSlash(link.filePath);

    // System files: write content directly to MFS.
    if (this.isSystemFile(normalPath)) {
      this.logger.debug(`writeDocument: system file, writing directly to MFS: ${normalPath}`);
      await this.writeMetadataFile(link, metadata);
      await this.writeDataFile(normalPath, Readable.from(buffer));
      return;
    }

    // User content files: add blocks to IPFS + write the MFS pointer.
    const pointerPath = normalPath + POINTER_SUFFIX;

    // 1. Add blocks to IPFS, get the CID — does NOT write to MFS.
    const cid = await this.ipfsHelper.addContent(Readable.from(buffer));

    // 2. Write the tiny pointer JSON to MFS (the only MFS entry for this file).
    const pointer = JSON.stringify(
      { type: 'ipfs-pointer', cid, size: buffer.length, contentType: metadata.contentType ?? '' },
    );

    const wroteMetadata = await this.writeMetadataFile(link, metadata);
    try {
      await this.writeDataFile(pointerPath, Readable.from(Buffer.from(pointer)));
    } catch (error: unknown) {
      if (wroteMetadata) {
        const metaLink = await this.resourceMapper.mapUrlToFilePath(identifier, true);
        try {
          await this.ipfsHelper.unlink(this.ensureLeadingSlash(metaLink.filePath));
        } catch {
          // Ignore cleanup failure.
        }
      }
      throw error;
    }
  }

  /**
   * Creates the corresponding folder if necessary and writes metadata if necessary.
   */
  public async writeContainer(identifier: ResourceIdentifier, metadata: RepresentationMetadata): Promise<void> {
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);

    try {
      await this.ipfsHelper.mkdir(this.ensureLeadingSlash(link.filePath));
    } catch (error: unknown) {
      // Ignore if the directory already exists.
      if (!isSystemError(error) || error.code !== 'EEXIST') {
        throw error;
      }
    }

    await this.writeMetadataFile(link, metadata);
  }

  public async writeMetadata(identifier: ResourceIdentifier, metadata: RepresentationMetadata): Promise<void> {
    const metadataLink = await this.resourceMapper.mapUrlToFilePath(identifier, true);
    await this.writeMetadataFile(metadataLink, metadata);
  }

  /**
   * Removes the corresponding file/folder (and metadata file).
   * Handles both regular files and pointer files (`.ipfs-ptr`).
   */
  public async deleteResource(identifier: ResourceIdentifier): Promise<void> {
    const metaLink = await this.resourceMapper.mapUrlToFilePath(identifier, true);
    try {
      await this.ipfsHelper.unlink(this.ensureLeadingSlash(metaLink.filePath));
    } catch (error: unknown) {
      // Ignore if the metadata file does not exist.
      if (!isSystemError(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }

    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);

    if (!isContainerIdentifier(identifier)) {
      const normalPath = this.ensureLeadingSlash(link.filePath);
      const pointerPath = normalPath + POINTER_SUFFIX;
      if (await this.ipfsHelper.exists(pointerPath)) {
        await this.ipfsHelper.unlink(pointerPath);
      } else {
        const stats = await this.getStats(normalPath);
        if (!stats.isFile()) {
          throw new NotFoundHttpError();
        }
        await this.ipfsHelper.unlink(normalPath);
      }
    } else {
      const stats = await this.getStats(this.ensureLeadingSlash(link.filePath));
      if (stats.isDirectory()) {
        await this.ipfsHelper.rmdir(this.ensureLeadingSlash(link.filePath));
      } else {
        throw new NotFoundHttpError();
      }
    }
  }

  /**
   * Gets the Stats object corresponding to the given file path.
   *
   * @param path - File path to get info from.
   *
   * @throws NotFoundHttpError
   * If the file/folder does not exist.
   */
  protected async getStats(path: string): Promise<IpfsStats> {
    try {
      return await this.ipfsHelper.lstat(path);
    } catch (error: unknown) {
      if (isSystemError(error) && error.code === 'ENOENT') {
        throw new NotFoundHttpError('', { cause: error });
      }
      throw error;
    }
  }

  /**
   * Reads and generates all metadata relevant for the given file.
   *
   * @param link - Path related metadata.
   * @param stats - Stats object of the corresponding file.
   */
  private async getFileMetadata(link: ResourceLink, stats: IpfsStats): Promise<RepresentationMetadata> {
    const metadata = await this.getBaseMetadata(link, stats, false);
    // If the resource uses an unsupported content-type, the original was stored in the metadata file.
    if (typeof metadata.contentType === 'undefined') {
      metadata.set(CONTENT_TYPE_TERM, link.contentType);
    }
    return metadata;
  }

  /**
   * Reads and generates all metadata relevant for the given directory.
   *
   * @param link - Path related metadata.
   * @param stats - Stats object of the corresponding directory.
   */
  private async getDirectoryMetadata(link: ResourceLink, stats: IpfsStats): Promise<RepresentationMetadata> {
    return this.getBaseMetadata(link, stats, true);
  }

  /**
   * Writes the metadata of the resource to a metadata file.
   *
   * @param link - Path related metadata of the resource.
   * @param metadata - Metadata to write.
   *
   * @returns True if data was written to a file.
   */
  protected async writeMetadataFile(link: ResourceLink, metadata: RepresentationMetadata): Promise<boolean> {
    // These are stored by filesystem conventions.
    metadata.remove(RDF.terms.type, LDP.terms.Resource);
    metadata.remove(RDF.terms.type, LDP.terms.Container);
    metadata.remove(RDF.terms.type, LDP.terms.BasicContainer);
    metadata.removeAll(DC.terms.modified);
    // Only remove the content-type when dealing with a supported media type.
    if (isContainerPath(link.filePath) || typeof link.contentType !== 'undefined') {
      metadata.removeAll(CONTENT_TYPE_TERM);
    }
    // These are always recomputed from IPFS stats at read time — never persist them.
    metadata.removeAll(POSIX.terms.size);
    metadata.removeAll(POSIX.terms.mtime);
    metadata.removeAll(toNamedTerm(IPFS_CID_PREDICATE));
    const quads = metadata.quads();
    const metadataLink = await this.resourceMapper.mapUrlToFilePath(link.identifier, true);
    let wroteMetadata: boolean;

    if (quads.length > 0) {
      const serializedMetadata = serializeQuads(quads, metadataLink.contentType);
      await this.writeDataFile(this.ensureLeadingSlash(metadataLink.filePath), serializedMetadata);
      wroteMetadata = true;
    } else {
      // Delete the existing metadata file if no metadata needs to be stored.
      try {
        await this.ipfsHelper.unlink(this.ensureLeadingSlash(metadataLink.filePath));
      } catch (error: unknown) {
        if (!isSystemError(error) || error.code !== 'ENOENT') {
          throw error;
        }
      }
      wroteMetadata = false;
    }
    return wroteMetadata;
  }

  /**
   * Generates metadata relevant for any resource stored by this accessor.
   *
   * @param link - Path related metadata.
   * @param stats - Stats object of the corresponding resource.
   * @param isContainer - If the path points to a container (directory) or not.
   */
  private async getBaseMetadata(link: ResourceLink, stats: IpfsStats, isContainer: boolean):
  Promise<RepresentationMetadata> {
    const metadata = await this.getRawMetadata(link.identifier);
    addResourceMetadata(metadata, isContainer);
    this.addPosixMetadata(metadata, stats);
    this.addIpfsMetadata(metadata, stats);
    return metadata;
  }

  /**
   * Reads the metadata from the corresponding metadata file.
   * Returns empty metadata if there is no metadata file.
   *
   * @param identifier - Identifier of the resource (not the metadata!).
   */
  private async getRawMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata> {
    try {
      const metadataLink = await this.resourceMapper.mapUrlToFilePath(identifier, true);

      // Check if the metadata file exists first.
      await this.ipfsHelper.lstat(this.ensureLeadingSlash(metadataLink.filePath));

      const readMetadataStream = guardStream(await this.ipfsHelper.read(this.ensureLeadingSlash(metadataLink.filePath)));
      const quads = await parseQuads(
        readMetadataStream,
        { format: metadataLink.contentType, baseIRI: identifier.path },
      );
      return new RepresentationMetadata(identifier).addQuads(quads);
    } catch (error: unknown) {
      // The metadata file does not exist so return empty metadata.
      if (!isSystemError(error) || error.code !== 'ENOENT') {
        throw error;
      }
      return new RepresentationMetadata(identifier);
    }
  }

  /**
   * Generate metadata for all children in a container.
   *
   * @param link - Path related metadata.
   */
  private async* getChildMetadata(link: ResourceLink): AsyncIterableIterator<RepresentationMetadata> {
    const files = await this.ipfsHelper.readdir(this.ensureLeadingSlash(link.filePath));

    for (const childName of files) {
      // IPFS path for operations.
      const childPathIpfs = joinFilePath(this.ensureLeadingSlash(link.filePath), childName);
      // Full path for URL mapping.
      const childPath = joinFilePath(link.filePath, childName);
      let childStats;
      try {
        childStats = await this.getStats(childPathIpfs);
      } catch {
        // Skip this entry if the stats could not be retrieved.
        continue;
      }

      // Ignore non-file/directory entries.
      if (!childStats.isFile() && !childStats.isDirectory()) {
        continue;
      }

      const childLink = await this.resourceMapper.mapFilePathToUrl(childPath, childStats.isDirectory());

      // Hide metadata files.
      if (childLink.isMetadata) {
        continue;
      }

      // Pointer files (`.ipfs-ptr`) represent files whose blocks live in IPFS.
      // Re-map to the actual resource name by stripping the `.ipfs-ptr` suffix and
      // synthesise metadata from the pointer JSON so the correct size is reported.
      if (childName.endsWith(POINTER_SUFFIX)) {
        const realName = childName.slice(0, -POINTER_SUFFIX.length);
        const realPath = joinFilePath(link.filePath, realName);
        let realLink;
        try {
          realLink = await this.resourceMapper.mapFilePathToUrl(realPath, false);
        } catch {
          continue;
        }
        if (realLink.isMetadata) {
          continue;
        }
        let size = childStats.size;
        try {
          const pointer = await this.readPointer(childPathIpfs);
          size = pointer.size;
        } catch {
          // Use the fallback size.
        }
        const ptrMeta = new RepresentationMetadata(realLink.identifier);
        addResourceMetadata(ptrMeta, false);
        const virtualStats = Object.assign({}, childStats, { size }) as IpfsStats;
        this.addPosixMetadata(ptrMeta, virtualStats);
        const { contentType: ptrContentType, identifier: ptrIdentifier } = realLink;
        if (ptrContentType) {
          try {
            const { value } = parseContentType(ptrContentType);
            ptrMeta.add(RDF.terms.type, toNamedTerm(`${IANA.namespace}${value}#Resource`));
          } catch {
            this.logger.warn(`Detected an invalid content-type "${ptrContentType}" for ${ptrIdentifier.path}`);
          }
        }
        yield ptrMeta;
        continue;
      }

      const metadata = new RepresentationMetadata(childLink.identifier);
      addResourceMetadata(metadata, childStats.isDirectory());
      this.addPosixMetadata(metadata, childStats);

      // Containers will not have a content-type.
      const { contentType, identifier } = childLink;
      if (contentType) {
        try {
          const { value } = parseContentType(contentType);
          metadata.add(RDF.terms.type, toNamedTerm(`${IANA.namespace}${value}#Resource`));
        } catch {
          this.logger.warn(`Detected an invalid content-type "${contentType}" for ${identifier.path}`);
        }
      }

      yield metadata;
    }
  }

  /**
   * Helper function to add filesystem related metadata.
   *
   * @param metadata - Metadata object to add to.
   * @param stats - Stats of the file/directory corresponding to the resource.
   */
  private addPosixMetadata(metadata: RepresentationMetadata, stats: IpfsStats): void {
    updateModifiedDate(metadata, stats.mtime);
    // removeAll before add — prevents stale values from old .meta files leaking into responses.
    metadata.removeAll(POSIX.terms.mtime);
    metadata.add(
      POSIX.terms.mtime,
      toLiteral(Math.floor(stats.mtime.getTime() / 1000), XSD.terms.integer),
      SOLID_META.terms.ResponseMetadata,
    );
    if (!stats.isDirectory()) {
      metadata.removeAll(POSIX.terms.size);
      metadata.add(POSIX.terms.size, toLiteral(stats.size, XSD.terms.integer), SOLID_META.terms.ResponseMetadata);
    }
  }

  /**
   * Helper function to add IPFS-specific metadata (the CID).
   *
   * @param metadata - Metadata object to add to.
   * @param stats - Stats of the file/directory corresponding to the resource.
   */
  private addIpfsMetadata(metadata: RepresentationMetadata, stats: IpfsStats): void {
    // removeAll before add — prevents a stale CID from old .meta files leaking into responses.
    metadata.removeAll(toNamedTerm(IPFS_CID_PREDICATE));
    const cidString = stats.cid.toString();
    metadata.add(
      toNamedTerm(IPFS_CID_PREDICATE),
      toNamedTerm(`ipfs://${cidString}`),
      SOLID_META.terms.ResponseMetadata,
    );
  }

  /**
   * Verifies whether there already is a file corresponding to the given resource.
   * If so, that file is removed if it does not match the path given in the input
   * ResourceLink. Also cleans up any pointer file associated with the old path.
   *
   * @param link - ResourceLink corresponding to the new resource data.
   */
  protected async verifyExistingExtension(link: ResourceLink): Promise<void> {
    try {
      // Delete the old file with the (now) wrong extension.
      const oldLink = await this.resourceMapper.mapUrlToFilePath(link.identifier, false);
      if (oldLink.filePath !== link.filePath) {
        const oldPath = this.ensureLeadingSlash(oldLink.filePath);
        // Clean up both the regular file and any pointer for the old path.
        try {
          await this.ipfsHelper.unlink(oldPath + POINTER_SUFFIX);
        } catch {
          // No pointer to clean up.
        }
        await this.ipfsHelper.unlink(oldPath);
      }
    } catch (error: unknown) {
      // Ignore if the old file does not exist.
      if (!isSystemError(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /**
   * Helper function to create a data file in IPFS.
   *
   * @param path - The filepath of the file to be created.
   * @param data - The data to be put in the file.
   */
  protected async writeDataFile(path: string, data: Readable): Promise<void> {
    await this.ipfsHelper.write({ path, content: data });
  }

  /**
   * Read and parse the JSON pointer stored at pointerPath.
   */
  private async readPointer(pointerPath: string): Promise<IpfsPointer> {
    const stream = await this.ipfsHelper.read(pointerPath);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return JSON.parse(Buffer.concat(chunks as unknown as Uint8Array[]).toString('utf8')) as IpfsPointer;
  }
}
