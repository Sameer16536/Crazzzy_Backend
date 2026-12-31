import { prisma } from '../../config/db';
import { deleteCloudinaryAsset } from './storageService';

export interface CleanupOptions {
  abandonedDays?: number;
  deliveredDays?: number;
  dryRun?: boolean;
}

export interface CleanupSummary {
  dryRun: boolean;
  abandonedDays: number;
  deliveredDays: number;
  abandonedCleaned: number;
  abandonedBytesFreed: number;
  deliveredRawPruned: number;
  deliveredRawBytesFreed: number;
  totalBytesFreed: number;
  errors: string[];
}

export interface UploadStorageStats {
  activeCount: number;
  activeBytes: number;
  abandonedEligibleCount: number;
  abandonedEligibleBytes: number;
  deliveredRawEligibleCount: number;
  deliveredRawEligibleBytes: number;
  purgedCount: number;
  rawPrunedCount: number;
}

function extractSnapshotUploadIds(snapshots: { snapshotData: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const s of snapshots) {
    const data = s.snapshotData as { layers?: Array<{ customUpload?: { id?: string } | null }> } | null;
    for (const l of data?.layers || []) {
      if (l?.customUpload?.id) ids.add(l.customUpload.id);
    }
  }
  return ids;
}

async function analyzeCandidates(abandonedDays = 7, deliveredDays = 45) {
  const now = Date.now();
  const abandonedCutoff = new Date(now - Math.max(1, abandonedDays) * 24 * 60 * 60 * 1000);
  const deliveredCutoff = new Date(now - Math.max(7, deliveredDays) * 24 * 60 * 60 * 1000);

  const [activeUploads, cartConfigs, orderedConfigs, allSnapshots, completedOrders, activeOrders] =
    await Promise.all([
      prisma.customUpload.findMany({
        where: { status: 'ACTIVE' },
        select: {
          id: true,
          fileSizeBytes: true,
          previewPublicId: true,
          productionStorageDriver: true,
          productionStorageKey: true,
          createdAt: true,
        },
      }),
      prisma.cartItem.findMany({
        where: { configurationId: { not: null } },
        select: {
          configuration: {
            select: {
              layers: {
                where: { customUploadId: { not: null } },
                select: { customUploadId: true },
              },
            },
          },
        },
      }),
      prisma.customerConfiguration.findMany({
        where: { status: 'ORDERED' },
        select: {
          layers: {
            where: { customUploadId: { not: null } },
            select: { customUploadId: true },
          },
        },
      }),
      prisma.configurationSnapshot.findMany({
        select: { id: true, snapshotData: true },
      }),
      prisma.order.findMany({
        where: { status: { in: ['DELIVERED', 'CANCELLED'] } },
        select: {
          id: true,
          deliveredAt: true,
          createdAt: true,
          items: {
            where: { configurationSnapshotId: { not: null } },
            select: { configurationSnapshotId: true },
          },
        },
      }),
      prisma.order.findMany({
        where: { status: { in: ['PENDING', 'PAID', 'SHIPPED'] } },
        select: {
          items: {
            where: { configurationSnapshotId: { not: null } },
            select: { configurationSnapshotId: true },
          },
        },
      }),
    ]);

  // Upload IDs currently referenced by any cart, ordered config, or snapshot
  const protectedFromAbandoned = extractSnapshotUploadIds(allSnapshots);
  for (const ci of cartConfigs) {
    for (const l of ci.configuration?.layers || []) {
      if (l.customUploadId) protectedFromAbandoned.add(l.customUploadId);
    }
  }
  for (const oc of orderedConfigs) {
    for (const l of oc.layers) {
      if (l.customUploadId) protectedFromAbandoned.add(l.customUploadId);
    }
  }

  // Snapshot ID -> upload IDs map to distinguish active orders vs expired delivered orders
  const snapshotMap = new Map(allSnapshots.map((s) => [s.id, extractSnapshotUploadIds([s])]));

  const activeOrderUploadIds = new Set<string>();
  for (const ao of activeOrders) {
    for (const item of ao.items) {
      if (!item.configurationSnapshotId) continue;
      snapshotMap.get(item.configurationSnapshotId)?.forEach((uid) => activeOrderUploadIds.add(uid));
    }
  }

  const recentDeliveredUploadIds = new Set<string>();
  const expiredDeliveredUploadIds = new Set<string>();
  for (const co of completedOrders) {
    const completedAt = co.deliveredAt || co.createdAt;
    const isExpired = completedAt < deliveredCutoff;
    for (const item of co.items) {
      if (!item.configurationSnapshotId) continue;
      snapshotMap.get(item.configurationSnapshotId)?.forEach((uid) => {
        if (isExpired) expiredDeliveredUploadIds.add(uid);
        else recentDeliveredUploadIds.add(uid);
      });
    }
  }

  const abandonedCandidates = activeUploads.filter(
    (u) => u.createdAt < abandonedCutoff && !protectedFromAbandoned.has(u.id)
  );

  const deliveredRawCandidates = activeUploads.filter(
    (u) =>
      Boolean(u.productionStorageKey) &&
      u.productionStorageDriver === 'cloudinary' &&
      expiredDeliveredUploadIds.has(u.id) &&
      !activeOrderUploadIds.has(u.id) &&
      !recentDeliveredUploadIds.has(u.id)
  );

  return { activeUploads, abandonedCandidates, deliveredRawCandidates };
}

export async function getUploadStorageStats(abandonedDays = 7, deliveredDays = 45): Promise<UploadStorageStats> {
  const [{ activeUploads, abandonedCandidates, deliveredRawCandidates }, purgedCount, rawPrunedCount] =
    await Promise.all([
      analyzeCandidates(abandonedDays, deliveredDays),
      prisma.customUpload.count({ where: { status: 'PURGED' } }),
      prisma.customUpload.count({ where: { status: 'RAW_PRUNED' } }),
    ]);

  return {
    activeCount: activeUploads.length,
    activeBytes: activeUploads.reduce((sum, u) => sum + u.fileSizeBytes, 0),
    abandonedEligibleCount: abandonedCandidates.length,
    abandonedEligibleBytes: abandonedCandidates.reduce((sum, u) => sum + u.fileSizeBytes, 0),
    deliveredRawEligibleCount: deliveredRawCandidates.length,
    deliveredRawEligibleBytes: deliveredRawCandidates.reduce((sum, u) => sum + u.fileSizeBytes, 0),
    purgedCount,
    rawPrunedCount,
  };
}

/**
 * Purges expired unordered uploads completely and prunes heavy raw files on old delivered orders
 * while keeping lightweight previews intact for customer Order History.
 */
export async function cleanupCustomUploads(options: CleanupOptions = {}): Promise<CleanupSummary> {
  const abandonedDays = Math.max(1, Number(options.abandonedDays ?? 7));
  const deliveredDays = Math.max(7, Number(options.deliveredDays ?? 45));
  const dryRun = Boolean(options.dryRun);

  const { abandonedCandidates, deliveredRawCandidates } = await analyzeCandidates(abandonedDays, deliveredDays);
  const errors: string[] = [];
  let abandonedCleaned = 0;
  let abandonedBytesFreed = 0;
  let deliveredRawPruned = 0;
  let deliveredRawBytesFreed = 0;

  for (const upload of abandonedCandidates) {
    try {
      if (!dryRun) {
        if (upload.previewPublicId) {
          await deleteCloudinaryAsset(upload.previewPublicId, 'image', 'upload');
        }
        if (upload.productionStorageDriver === 'cloudinary' && upload.productionStorageKey) {
          await deleteCloudinaryAsset(upload.productionStorageKey, 'raw', 'authenticated');
        }
        await prisma.customUpload.update({
          where: { id: upload.id },
          data: {
            status: 'PURGED',
            previewUrl: '',
            previewPublicId: null,
            productionStorageKey: '',
          },
        });
      }
      abandonedCleaned++;
      abandonedBytesFreed += upload.fileSizeBytes;
    } catch (err: any) {
      errors.push(`Abandoned ${upload.id}: ${err?.message || 'failed'}`);
    }
  }

  for (const upload of deliveredRawCandidates) {
    try {
      if (!dryRun) {
        if (upload.productionStorageDriver === 'cloudinary' && upload.productionStorageKey) {
          await deleteCloudinaryAsset(upload.productionStorageKey, 'raw', 'authenticated');
        }
        await prisma.customUpload.update({
          where: { id: upload.id },
          data: {
            status: 'RAW_PRUNED',
            productionStorageKey: '',
          },
        });
      }
      deliveredRawPruned++;
      deliveredRawBytesFreed += upload.fileSizeBytes;
    } catch (err: any) {
      errors.push(`DeliveredRaw ${upload.id}: ${err?.message || 'failed'}`);
    }
  }

  return {
    dryRun,
    abandonedDays,
    deliveredDays,
    abandonedCleaned,
    abandonedBytesFreed,
    deliveredRawPruned,
    deliveredRawBytesFreed,
    totalBytesFreed: abandonedBytesFreed + deliveredRawBytesFreed,
    errors,
  };
}

let cleanupTimerStarted = false;
let cleanupRunning = false;

export function startUploadCleanupScheduler() {
  if (cleanupTimerStarted || process.env.UPLOAD_CLEANUP_ENABLED === 'false') return;
  if (!process.env.CLOUDINARY_CLOUD_NAME) return;
  cleanupTimerStarted = true;

  const runSafe = async () => {
    if (cleanupRunning) return;
    cleanupRunning = true;
    try {
      const summary = await cleanupCustomUploads({ abandonedDays: 7, deliveredDays: 45, dryRun: false });
      if (summary.abandonedCleaned > 0 || summary.deliveredRawPruned > 0) {
        console.log(
          `[UploadCleanup] Freed ${(summary.totalBytesFreed / (1024 * 1024)).toFixed(2)} MB ` +
            `(abandoned=${summary.abandonedCleaned}, deliveredRaw=${summary.deliveredRawPruned})`
        );
      }
    } catch (err: any) {
      console.warn('[UploadCleanup] Scheduled run failed:', err?.message || err);
    } finally {
      cleanupRunning = false;
    }
  };

  // Run 60s after boot, then once every 24h
  const initialTimer = setTimeout(runSafe, 60 * 1000);
  initialTimer.unref();

  const dailyTimer = setInterval(runSafe, 24 * 60 * 60 * 1000);
  dailyTimer.unref();
}
