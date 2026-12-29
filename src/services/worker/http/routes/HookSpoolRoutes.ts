import express, { type Application, type Request, type Response, type NextFunction } from 'express';
import { safeEqualSecret } from '../../../../shared/local-api-token.js';
import { HookSpool, remoteHookSpoolReceipt, type HookSpoolConsumedMarkers } from '../../../../shared/hook-spool.js';
import { normalizeRemoteSpoolEntry, remoteSpoolEnvelopeSchema,
  remoteHookSpoolToken, REMOTE_SPOOL_PROTOCOL_VERSION } from '../../../../shared/hook-spool-remote.js';
import { BaseRouteHandler } from '../BaseRouteHandler.js';
import { logger } from '../../../../utils/logger.js';
import { isLiveObserverEvent } from '../../../../shared/observer-work-policy.js';
import { ingestHookSpoolEntry } from '../../hook-spool-drain.js';

export class HookSpoolRoutes extends BaseRouteHandler {
  /** Receipts of live events being stored right now. */
  private readonly ingesting = new Set<string>();

  constructor(
    private readonly spool: HookSpool,
    private readonly consumedMarkers: () => HookSpoolConsumedMarkers,
    private readonly requestDrain: () => void,
    private readonly getToken: () => string,
    private readonly maxBodyBytes: string | number = 5 * 1024 * 1024,
  ) { super(); }

  setupRoutes(app: Application): void {
    const configuredLimit = Number(this.maxBodyBytes);
    const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 5 * 1024 * 1024;
    app.post('/api/spool/ingest', this.authenticate, express.json({ limit }), this.wrapHandler(this.handleIngest));
  }

  private authenticate = (req: Request, res: Response, next: NextFunction): void => {
    const token = remoteHookSpoolToken(this.getToken());
    if (!token) {
      res.status(503).json({ error: 'Remote spool ingestion is disabled; configure CLAUDE_MEM_WORKER_INGEST_TOKEN' });
      return;
    }
    // Hash both sides to fixed 32-byte digests so the comparison neither throws
    // on a length mismatch nor answers "wrong length" faster than "wrong bytes".
    if (!safeEqualSecret(req.get('authorization') ?? '', `Bearer ${token}`)) {
      res.status(401).json({ error: 'Remote spool authentication failed' });
      return;
    }
    next();
  };

  private handleIngest = async (req: Request, res: Response): Promise<void> => {
    if (req.body?.protocolVersion !== REMOTE_SPOOL_PROTOCOL_VERSION) {
      res.status(400).json({ error: 'Unsupported remote spool protocol', code: 'UNSUPPORTED_SPOOL_PROTOCOL' });
      return;
    }
    const parsed = remoteSpoolEnvelopeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid remote spool envelope', code: 'INVALID_SPOOL_ENTRY' });
      return;
    }
    const entry = normalizeRemoteSpoolEntry(parsed.data.entry);
    if (isLiveObserverEvent(entry.kind)) {
      // The client keeps its copy until this answer and resends it otherwise,
      // so accept only what ingest took. The receipt makes a resend harmless.
      const receipt = remoteHookSpoolReceipt(entry);
      const markers = this.consumedMarkers();
      if (!markers.isConsumed(receipt)) {
        // Reserve synchronously before any await, so a concurrent resend
        // neither ingests it twice nor is told it was stored too early.
        if (this.ingesting.has(receipt)) {
          res.status(503).json({ error: 'This event is still being stored; retry later' });
          return;
        }
        this.ingesting.add(receipt);
        try {
          // Stored is enough: ingest goes on to start the observer, which can
          // wait behind other sessions far longer than the client does.
          let markStored = () => {};
          const stored = new Promise<true>(resolve => { markStored = () => resolve(true); });
          const ingest = ingestHookSpoolEntry(entry, markStored);
          const outcome = await Promise.race([stored, ingest]);
          if (outcome === false) {
            res.status(503).json({ error: 'The worker could not store this event yet; retry later' });
            return;
          }
          markers.markConsumed(receipt, Date.now());
          ingest.catch((error: unknown) => {
            logger.warn('HTTP', 'A stored remote event did not start the observer; the queue feeds it later', { kind: entry.kind },
              error instanceof Error ? error : new Error(String(error)));
          });
        } finally {
          this.ingesting.delete(receipt);
        }
      }
      res.status(202).json({ protocolVersion: REMOTE_SPOOL_PROTOCOL_VERSION, status: 'accepted', receipt });
      return;
    }
    const receipt = this.spool.enqueueRemote(entry, this.consumedMarkers());
    logger.debug('HTTP', 'Remote hook spool event accepted', { kind: entry.kind, receipt });
    this.requestDrain();
    res.status(202).json({ protocolVersion: REMOTE_SPOOL_PROTOCOL_VERSION, status: 'accepted', receipt });
  };
}
