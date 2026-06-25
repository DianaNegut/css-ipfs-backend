import * as mime from 'mime-types';
import type { ResourceIdentifier, ResourceLink } from '@solid/community-server';
import {
  DEFAULT_CUSTOM_TYPES,
  ExtensionBasedMapper,
  getLoggerFor,
  joinFilePath,
  NotImplementedHttpError,
} from '@solid/community-server';
import type { IpfsHelper } from './IpfsHelper';

/**
 * Extension of {@link ExtensionBasedMapper} that resolves `$`-extension files
 * (e.g. `card$.ttl`) by listing directories in IPFS MFS instead of the local
 * filesystem.
 *
 * It fully overrides {@link ExtensionBasedMapper.mapUrlToDocumentPath} so it works
 * against an **unmodified** Community Solid Server: when the content-type is
 * unknown it lists the parent directory through {@link IpfsHelper} to find the
 * stored filename. The default implementation reads the local disk
 * (`fsPromises.readdir`), where IPFS-backed files do not exist.
 *
 * The final translation reproduces `BaseFileIdentifierMapper.mapUrlToDocumentPath`
 * directly, bypassing the parent {@link ExtensionBasedMapper} logic which would
 * otherwise re-read the local disk.
 */
export class IpfsExtensionBasedMapper extends ExtensionBasedMapper {
  protected override readonly logger = getLoggerFor(this);
  private readonly ipfsHelper: IpfsHelper;
  // Own copies of the content-type tables (the parent keeps these private).
  private readonly ipfsCustomTypes: Record<string, string>;
  private readonly ipfsCustomExtensions: Record<string, string>;

  public constructor(
    base: string,
    rootFilepath: string,
    ipfsHelper: IpfsHelper,
    customTypes?: Record<string, string>,
  ) {
    super(base, rootFilepath, customTypes);
    this.ipfsHelper = ipfsHelper;

    if (!customTypes || Object.keys(customTypes).length === 0) {
      this.ipfsCustomTypes = DEFAULT_CUSTOM_TYPES;
    } else {
      this.ipfsCustomTypes = customTypes;
    }
    this.ipfsCustomExtensions = {};
    for (const [ extension, contentType ] of Object.entries(this.ipfsCustomTypes)) {
      this.ipfsCustomExtensions[contentType] = extension;
    }

    this.logger.info(`IpfsExtensionBasedMapper initialized with IPFS-backed directory listing`);
  }

  /**
   * Converts an absolute filesystem path to an IPFS MFS path.
   * Removes Windows drive letters, normalizes separators, and strips the prefix
   * up to the `.data*` directory.
   *
   * @param absolutePath - The absolute file path (e.g. `C:\\...\\.data\\d\\profile\\`).
   * @returns IPFS MFS path (e.g. `/.data/d/profile/`).
   */
  private toIpfsPath(absolutePath: string): string {
    // Remove Windows drive letter if present (C:/, D:/, etc.)
    let path = absolutePath.replace(/^[a-zA-Z]:[\\/]/u, '/');
    // Convert backslashes to forward slashes.
    path = path.replace(/\\/gu, '/');

    // Extract everything from the `.data` directory onwards.
    const dataMatch = path.match(/\/(\.data\d*)($|\/)/u);
    if (dataMatch) {
      const dataIndex = path.indexOf(dataMatch[1]);
      path = `/${path.substring(dataIndex)}`;
    }

    // Collapse double slashes.
    path = path.replace(/\/+/gu, '/');
    return path;
  }

  /**
   * Same contract as {@link ExtensionBasedMapper.mapUrlToDocumentPath}, but the
   * "find an existing file" lookup reads IPFS MFS instead of the local disk.
   */
  protected override async mapUrlToDocumentPath(
    identifier: ResourceIdentifier,
    filePath: string,
    contentType?: string,
  ): Promise<ResourceLink> {
    // Would conflict with how new extensions are stored.
    if (/\$\.\w+$/u.test(filePath)) {
      this.logger.warn(`Identifier ${identifier.path} contains a dollar sign before its extension`);
      throw new NotImplementedHttpError('Identifiers cannot contain a dollar sign before their extension');
    }

    // Existing file: resolve the stored filename through IPFS MFS.
    if (!contentType) {
      const [ , folder, documentName ] = /^(.*\/)([^/]*)$/u.exec(filePath)!;
      let fileName: string | undefined;
      try {
        const files = await this.ipfsHelper.readdir(this.toIpfsPath(folder));
        fileName = files.find((file): boolean =>
          file.startsWith(documentName) && /^(?:\$\..+)?$/u.test(file.slice(documentName.length)));
      } catch {
        // Parent folder does not exist (or is not a folder).
      }
      if (fileName) {
        filePath = joinFilePath(folder, fileName);
      }
      contentType = await this.getContentTypeFromPath(filePath);
    // If the extension of the identifier matches a different content-type than the one provided,
    // add a new extension to match the correct type.
    } else if (contentType !== await this.getContentTypeFromPath(filePath)) {
      let extension: string = mime.extension(contentType) || this.ipfsCustomExtensions[contentType];
      if (!extension) {
        extension = this.unknownMediaTypeExtension;
        contentType = undefined;
      }
      filePath += `$.${extension}`;
    }

    // Reproduce BaseFileIdentifierMapper.mapUrlToDocumentPath directly so the parent
    // ExtensionBasedMapper logic (which reads the local disk) is not executed again.
    if (!filePath.endsWith(`.${this.unknownMediaTypeExtension}`)) {
      contentType = await this.getContentTypeFromUrl(identifier, contentType);
    }
    this.logger.debug(`The path for ${identifier.path} is ${filePath}`);
    return { identifier, filePath, contentType, isMetadata: this.isMetadataPath(filePath) };
  }
}
