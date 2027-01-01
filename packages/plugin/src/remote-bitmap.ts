export const REMOTE_BITMAP_SYMBOL = Symbol.for('immich-remote-render.RemoteBitmap');

export interface LocalBitmapLike {
  close?(): void;
  [Symbol.dispose]?(): void;
}

export interface RemoteSessionHandle {
  sessionId: string;
  rendererUrl: string;
}

export interface RemoteBitmapOptions {
  sessionId: string;
  rendererUrl: string;
  width?: number;
  height?: number;
  isTransparent?: boolean;
  fallbackInput: string | Buffer;
  fallbackOptions?: Record<string, unknown>;
  closeRemote: (rendererUrl: string, sessionId: string) => Promise<void>;
}

export class RemoteBitmap {
  readonly [REMOTE_BITMAP_SYMBOL] = true;
  sessionId: string;
  rendererUrl: string;
  readonly width?: number;
  readonly height?: number;
  readonly isTransparent?: boolean;
  readonly fallbackInput: string | Buffer;
  readonly fallbackOptions?: Record<string, unknown>;
  localBitmap?: LocalBitmapLike;
  closed = false;

  private readonly closeRemote: (rendererUrl: string, sessionId: string) => Promise<void>;
  private localDecodePromise?: Promise<LocalBitmapLike>;
  private reopenPromise?: Promise<RemoteSessionHandle>;

  constructor(options: RemoteBitmapOptions) {
    this.sessionId = options.sessionId;
    this.rendererUrl = options.rendererUrl;
    this.width = options.width;
    this.height = options.height;
    this.isTransparent = options.isTransparent;
    this.fallbackInput = options.fallbackInput;
    this.fallbackOptions = options.fallbackOptions;
    this.closeRemote = options.closeRemote;
  }

  private disposeLocalBitmap(bitmap: LocalBitmapLike): void {
    if (typeof bitmap.close === 'function') {
      bitmap.close();
      return;
    }
    const disposeFn = bitmap[Symbol.dispose];
    if (typeof disposeFn === 'function') {
      disposeFn.call(bitmap);
    }
  }

  async getOrDecodeLocal(decodeFn: () => Promise<LocalBitmapLike>): Promise<LocalBitmapLike> {
    if (this.closed) {
      throw new Error('RemoteBitmap has been closed');
    }
    if (this.localBitmap) {
      return this.localBitmap;
    }
    if (!this.localDecodePromise) {
      this.localDecodePromise = decodeFn()
        .then((bmp) => {
          if (this.closed) {
            this.disposeLocalBitmap(bmp);
            this.localDecodePromise = undefined;
            throw new Error('RemoteBitmap has been closed');
          }
          this.localBitmap = bmp;
          return bmp;
        })
        .catch((err) => {
          this.localDecodePromise = undefined;
          throw err;
        });
    }
    return this.localDecodePromise;
  }

  async getOrReopenRemote(
    failedSessionIdOrReopenFn: string | (() => Promise<RemoteSessionHandle>),
    maybeReopenFn?: () => Promise<RemoteSessionHandle>,
  ): Promise<RemoteSessionHandle> {
    if (this.closed) {
      throw new Error('RemoteBitmap has been closed');
    }

    const failedSessionId = typeof failedSessionIdOrReopenFn === 'string' ? failedSessionIdOrReopenFn : undefined;
    const reopenFn = typeof failedSessionIdOrReopenFn === 'function' ? failedSessionIdOrReopenFn : maybeReopenFn!;

    if (failedSessionId !== undefined && this.sessionId !== failedSessionId && !this.reopenPromise) {
      return { sessionId: this.sessionId, rendererUrl: this.rendererUrl };
    }

    if (!this.reopenPromise) {
      const oldSessionId = this.sessionId;
      const oldRendererUrl = this.rendererUrl;

      this.reopenPromise = reopenFn()
        .then((handle) => {
          if (this.closed) {
            void this.closeRemote(handle.rendererUrl, handle.sessionId).catch(() => {});
            throw new Error('RemoteBitmap has been closed');
          }
          this.sessionId = handle.sessionId;
          this.rendererUrl = handle.rendererUrl;
          if (oldSessionId !== handle.sessionId || oldRendererUrl !== handle.rendererUrl) {
            void this.closeRemote(oldRendererUrl, oldSessionId).catch(() => {});
          }
          return handle;
        })
        .finally(() => {
          this.reopenPromise = undefined;
        });
    }
    return this.reopenPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.localBitmap) {
      this.disposeLocalBitmap(this.localBitmap);
    }
    void this.closeRemote(this.rendererUrl, this.sessionId).catch(() => {});
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

export function isRemoteBitmap(value: unknown): value is RemoteBitmap {
  return (
    typeof value === 'object' &&
    value !== null &&
    REMOTE_BITMAP_SYMBOL in value &&
    (value as Record<symbol, unknown>)[REMOTE_BITMAP_SYMBOL] === true
  );
}
