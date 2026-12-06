








import { createClient } from '@supabase/supabase-js';
import { BackupData, SyncConfig, Transaction, RecurringPlan, CategoryDef } from '../types';

let supabase: any = null;
let supabaseUrl: string | null = null;
let supabaseKey: string | null = null;
let syncHeaders: Record<string, string> | null = null;

// --- Interfaces for DB Rows ---
interface DBRow {
    sync_id: string;
    id: string;
    data: any;
    updated_at: number;
    deleted: boolean;
}

/**
 * Initialize Supabase Client
 */
export const initSupabase = (url: string, key: string, syncId = '') => {
    if (!url || !key) {
        supabase = null;
        supabaseUrl = null;
        supabaseKey = null;
        syncHeaders = null;
        return;
    }

    // App effects and sync actions can both initialize the service. Keep one
    // GoTrue client for a given Supabase endpoint/key and update only the
    // partition header as the active sync ID changes.
    if (supabase && supabaseUrl === url && supabaseKey === key && syncHeaders) {
        if (syncId) syncHeaders['x-gridfinance-sync-id'] = syncId;
        else delete syncHeaders['x-gridfinance-sync-id'];
        return;
    }

    syncHeaders = syncId ? { 'x-gridfinance-sync-id': syncId } : {};
    supabase = createClient(url, key, {
        global: { headers: syncHeaders },
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    supabaseUrl = url;
    supabaseKey = key;
};

// Helper: Get estimated size of payload in bytes
const getPayloadSize = (data: any) => {
    try {
        return new Blob([JSON.stringify(data)]).size;
    } catch (e) {
        return 0;
    }
};

// Helper: Fetch all rows with pagination to bypass 1000 row limit
const fetchAll = async (table: string, syncId: string, minTime: number): Promise<DBRow[]> => {
    if (!supabase) return [];
    
    let allRows: DBRow[] = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
        const from = page * pageSize;
        const to = from + pageSize - 1;

        const { data, error } = await supabase
            .from(table)
            .select('*')
            .eq('sync_id', syncId)
            .gt('updated_at', minTime)
            .range(from, to);
            
        if (error) throw error;
        
        if (data && data.length > 0) {
            allRows = allRows.concat(data as DBRow[]);
            if (data.length < pageSize) {
                hasMore = false;
            } else {
                page++;
            }
        } else {
            hasMore = false;
        }
    }
    return allRows;
};

const fetchPartitionIds = async (table: string, syncId: string): Promise<string[]> => {
    if (!supabase) throw new Error('Supabase is not initialized');
    const ids: string[] = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await supabase
            .from(table)
            .select('id')
            .eq('sync_id', syncId)
            .range(from, from + pageSize - 1);
        if (error) throw error;
        const rows = (data || []) as { id: string }[];
        ids.push(...rows.map(row => row.id));
        if (rows.length < pageSize) return ids;
    }
};

const fetchPartitionRows = async (table: string, syncId: string): Promise<DBRow[]> => {
    if (!supabase) throw new Error('Supabase is not initialized');
    const rows: DBRow[] = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from(table).select('*').eq('sync_id', syncId).range(from, from + 999);
        if (error) throw error;
        rows.push(...((data || []) as DBRow[]));
        if (!data || data.length < 1000) return rows;
    }
};

/** Tombstone all synchronized records for this syncId and reset shared metadata. */
export const clearSyncData = async (config: SyncConfig): Promise<{ success: boolean; error?: unknown }> => {
    if (!supabase || !config.syncId) return { success: false, error: new Error('Sync is not configured') };
    const timestamp = Date.now();
    try {
        const [transactionIds, planIds, categoryIds] = await Promise.all([
            fetchPartitionIds('grid_transactions', config.syncId),
            fetchPartitionIds('grid_plans', config.syncId),
            fetchPartitionIds('grid_categories', config.syncId),
        ]);
        const tombstones = (ids: string[]) => ids.map(id => ({
            sync_id: config.syncId,
            id,
            data: {},
            updated_at: timestamp,
            deleted: true,
        }));

        await batchUpsert('grid_transactions', tombstones(transactionIds));
        await batchUpsert('grid_plans', tombstones(planIds));
        await batchUpsert('grid_categories', tombstones(categoryIds));

        const { error } = await supabase.from('grid_metadata').upsert({
            sync_id: config.syncId,
            cycle_start_day: 1,
            updated_at: timestamp,
        }, { onConflict: 'sync_id' });
        if (error) throw error;
        return { success: true };
    } catch (error) {
        // Some tables may already have been tombstoned. Keep local data intact
        // and report failure so the user can retry the idempotent operation.
        return { success: false, error };
    }
};

/** Reconcile a complete backup into only the selected cloud partition. */
export const reconcileImportedBackup = async (config: SyncConfig, backup: BackupData): Promise<{ success: boolean; backup?: BackupData; error?: unknown }> => {
    if (!config.enabled) return { success: true, backup };
    if (!supabase || !config.syncId) return { success: false, error: new Error('Sync is not configured') };
    try {
        const [cloudTransactions, cloudPlans, cloudCategories, cloudMetadata] = await Promise.all([
            fetchPartitionRows('grid_transactions', config.syncId),
            fetchPartitionRows('grid_plans', config.syncId),
            fetchPartitionRows('grid_categories', config.syncId),
            supabase.from('grid_metadata').select('updated_at').eq('sync_id', config.syncId).maybeSingle(),
        ]);
        if (cloudMetadata.error) throw cloudMetadata.error;
        const latestCloudTime = [...cloudTransactions, ...cloudPlans, ...cloudCategories].reduce((latest, row) => Math.max(latest, row.updated_at), cloudMetadata.data?.updated_at || 0);
        let timestamp = Math.max(Date.now(), latestCloudTime) + 1;
        const imported: BackupData = {
            ...backup,
            transactions: backup.transactions.map(item => ({ ...item, lastModified: timestamp++ })),
            plans: backup.plans.map(item => ({ ...item, lastModified: timestamp++ })),
            categoryDefs: (backup.categoryDefs || []).map(item => ({ ...item, lastModified: timestamp++ })),
            transactionDeletedIds: { ...(backup.transactionDeletedIds || {}) },
            planDeletedIds: { ...(backup.planDeletedIds || {}) },
            deletedCategoryIds: { ...(backup.deletedCategoryIds || {}) },
            deletedCategoryNames: { ...(backup.deletedCategoryNames || {}) },
            cycleStartDayLastModified: timestamp++,
        };
        const makeRows = (records: any[], cloudRows: DBRow[], tombstones: Record<string, number>, names?: Record<string, string>) => {
            const activeIds = new Set(records.map(record => record.id));
            const remoteIds = new Set(cloudRows.map(row => row.id));
            for (const id of remoteIds) if (!activeIds.has(id)) {
                tombstones[id] = timestamp++;
                const cloudCategory = cloudRows.find(row => row.id === id);
                if (names && typeof cloudCategory?.data?.name === 'string') names[id] = cloudCategory.data.name;
            }
            for (const record of records) delete tombstones[record.id];
            const rows = records.map(record => ({ sync_id: config.syncId, id: record.id, data: record, updated_at: record.lastModified, deleted: false }));
            for (const id of Object.keys(tombstones)) {
                const updatedAt = timestamp++;
                tombstones[id] = updatedAt;
                rows.push({ sync_id: config.syncId, id, data: names?.[id] ? { name: names[id] } : {}, updated_at: updatedAt, deleted: true });
            }
            return rows;
        };
        const transactionRows = makeRows(imported.transactions, cloudTransactions, imported.transactionDeletedIds!);
        const planRows = makeRows(imported.plans, cloudPlans, imported.planDeletedIds!);
        const categoryRows = makeRows(imported.categoryDefs!, cloudCategories, imported.deletedCategoryIds!, imported.deletedCategoryNames);

        await batchUpsert('grid_transactions', transactionRows);
        await batchUpsert('grid_plans', planRows);
        await batchUpsert('grid_categories', categoryRows);
        const { error } = await supabase.from('grid_metadata').upsert({
            sync_id: config.syncId, cycle_start_day: imported.cycleStartDay, updated_at: imported.cycleStartDayLastModified,
        }, { onConflict: 'sync_id' });
        if (error) throw error;
        return { success: true, backup: imported };
    } catch (error) {
        return { success: false, error };
    }
};

// Postgres rejects an upsert that touches the same (sync_id, id) twice (code 21000).
// A deterministic ID (e.g. a re-applied recurring occurrence) can exist both as a
// live record and as an older local tombstone. Keep one row per ID across the given
// lists: newer updated_at wins; a tie goes to the tombstone, matching local merge.
const rowBeats = (a: any, b: any) =>
    (a.updated_at || 0) > (b.updated_at || 0) || ((a.updated_at || 0) === (b.updated_at || 0) && !!a.deleted && !b.deleted);

export const dropSupersededRows = (...lists: any[][]) => {
    const winners = new Map<string, any>();
    for (const list of lists) for (const row of list) {
        const current = winners.get(row.id);
        if (!current || rowBeats(row, current)) winners.set(row.id, row);
    }
    for (const list of lists) {
        const kept = list.filter(row => winners.get(row.id) === row);
        list.splice(0, list.length, ...kept);
    }
};

// Helper: Batch Upsert to avoid payload size limits
const batchUpsert = async (table: string, rows: any[]) => {
    rows = [...rows];
    dropSupersededRows(rows);
    if (!rows.length) return;
    const BATCH_SIZE = 200; 
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const chunk = rows.slice(i, i + BATCH_SIZE);
        const { error } = await supabase.from(table).upsert(chunk, { onConflict: 'sync_id,id' });
        if (error) throw error;
    }
};

/**
 * PULL: Fetches only items that have changed since the last sync.
 */
export type PullChangesResult =
    | {
        success: true;
        changes: {
            transactions: DBRow[];
            plans: DBRow[];
            categories: DBRow[];
            metadata: { cycle_start_day: number, updated_at: number } | null;
            downloadSizeBytes: number;
        };
    }
    | { success: false; error: unknown };

export const pullChanges = async (config: SyncConfig, lastSyncedAt: number): Promise<PullChangesResult> => {
    if (!supabase || !config.syncId) return { success: false, error: new Error('Supabase is not initialized') };

    // SAFETY BUFFER: Subtract 5 minutes (300,000ms) from lastSyncedAt.
    const bufferedTimestamp = Math.max(0, lastSyncedAt - 300000);

    try {
        // 1. Fetch changed Transactions (with pagination)
        const txRows = await fetchAll('grid_transactions', config.syncId, bufferedTimestamp);

        // 2. Fetch changed Plans (with pagination)
        const planRows = await fetchAll('grid_plans', config.syncId, bufferedTimestamp);
        
        // 3. Fetch changed Categories (with pagination)
        const catRows = await fetchAll('grid_categories', config.syncId, bufferedTimestamp);

        // 4. Fetch Metadata (Cycle Start Day)
        const { data: metaRow, error: metaError } = await supabase
            .from('grid_metadata')
            .select('*')
            .eq('sync_id', config.syncId)
            .maybeSingle();

        if (metaError) throw metaError;

        // Calculate download size
        const downloadSizeBytes = getPayloadSize(txRows) + getPayloadSize(planRows) + getPayloadSize(catRows) + (metaRow ? getPayloadSize(metaRow) : 0);

        return {
            success: true,
            changes: {
                transactions: txRows,
                plans: planRows,
                categories: catRows,
                metadata: metaRow as { cycle_start_day: number, updated_at: number } | null,
                downloadSizeBytes
            }
        };

    } catch (e: any) {
        // Handle Network Errors gracefully
        const msg = (e.message || String(e)).toLowerCase();
        const isNetworkError = 
            msg.includes('network') || 
            msg.includes('fetch') || 
            msg.includes('connection') ||
            msg.includes('offline') ||
            msg.includes('load failed') ||
            (e.name === 'TypeError'); // TypeError is thrown by fetch on network failure

        if (isNetworkError) {
            console.warn("Sync paused: Network unavailable.");
        } else {
            console.error("Sync Pull Error:", e);
            if (msg.includes('relation') && msg.includes('does not exist')) {
                console.error("IMPORTANT: You must run the SQL migration script in Supabase to create 'grid_transactions', 'grid_plans', and 'grid_categories' tables.");
            }
        }
        return { success: false, error: e };
    }
};

/**
 * PUSH: Upserts only items that have changed locally.
 */
export const pushChanges = async (
    config: SyncConfig, 
    transactions: Transaction[], 
    plans: RecurringPlan[], 
    categoryDefs: CategoryDef[],
    deletedIds: { [id: string]: number },
    cycleStartDay: number,
    lastSyncedAt: number,
    forceUploadIds: { transactions?: string[], plans?: string[] } = {},
    transactionDeletedIds: { [id: string]: number } = deletedIds,
    planDeletedIds: { [id: string]: number } = deletedIds,
    deletedCategoryIds: { [id: string]: number } = {},
    cycleStartDayLastModified = 0,
    deletedCategoryNames: Record<string, string> = {}
): Promise<{ success: boolean, uploadSizeBytes: number }> => {
    if (!supabase || !config.syncId) return { success: false, uploadSizeBytes: 0 };

    // Identify Changed Items (Created/Modified AFTER lastSyncedAt)
    
    // 1. Prepare Transactions
    const txUpserts = transactions
        .filter(t => !!t.lastModified || forceUploadIds.transactions?.includes(t.id))
        .map(t => ({
            sync_id: config.syncId,
            id: t.id,
            data: t,
            updated_at: t.lastModified,
            deleted: false
        }));

    // Add Deletions (Transactions)
    Object.entries(transactionDeletedIds).forEach(([id, ts]) => {
        if (ts > 0) {
            txUpserts.push({
                sync_id: config.syncId,
                id: id,
                data: {} as any, // Empty data for tombstone
                updated_at: ts,
                deleted: true
            });
        }
    });

    // 2. Prepare Plans
    const planUpserts = plans
        .filter(p => !!p.lastModified || forceUploadIds.plans?.includes(p.id))
        .map(p => ({
            sync_id: config.syncId,
            id: p.id,
            data: p,
            updated_at: p.lastModified,
            deleted: false
        }));
    
    // Add Deletions (Plans)
    const planDeletes: any[] = [];
    Object.entries(planDeletedIds).forEach(([id, ts]) => {
        if (ts > 0) {
             planDeletes.push({
                sync_id: config.syncId,
                id: id,
                data: {} as any,
                updated_at: ts,
                deleted: true
            });
        }
    });

    // 3. Prepare Categories
    const catUpserts = categoryDefs
        .filter(c => !!c.lastModified)
        .map(c => ({
            sync_id: config.syncId,
            id: c.id,
            data: c,
            updated_at: c.lastModified,
            deleted: false
        }));
    const catDeletes = Object.entries(deletedCategoryIds)
        .filter(([, ts]) => ts > 0)
        .map(([id, ts]) => ({ sync_id: config.syncId, id, data: deletedCategoryNames[id] ? { name: deletedCategoryNames[id] } : {}, updated_at: ts, deleted: true }));

    // One row per ID per table, decided before repair() can re-timestamp rows.
    dropSupersededRows(txUpserts);
    dropSupersededRows(planUpserts, planDeletes);
    dropSupersededRows(catUpserts, catDeletes);

    // Calculate Upload Size
    let uploadSizeBytes = 0;
    uploadSizeBytes += getPayloadSize(txUpserts);
    uploadSizeBytes += getPayloadSize(planUpserts);
    uploadSizeBytes += getPayloadSize(planDeletes);
    uploadSizeBytes += getPayloadSize(catUpserts);
    uploadSizeBytes += getPayloadSize(catDeletes);

    try {
        // Recover timestamped local operations stranded at/below the shared watermark
        // (for example by an older build running with a rolled-back clock). Only
        // rebase them when the cloud has no newer version of that ID.
        let repairTime = Math.max(Date.now(), lastSyncedAt + 1);
        const repair = async (table: string, operations: any[], forcedIds: string[] = []) => {
            const pending = operations.filter(row => row.updated_at <= lastSyncedAt && row.updated_at > 0 && !forcedIds.includes(row.id));
            for (let offset = 0; offset < pending.length; offset += 100) {
                const chunk = pending.slice(offset, offset + 100);
                const { data, error } = await supabase.from(table).select('id,updated_at').eq('sync_id', config.syncId).in('id', chunk.map(row => row.id));
                if (error) throw error;
                const cloudTimes = new Map((data || []).map((row: any) => [row.id, row.updated_at]));
                for (const row of chunk) {
                    const cloudTime = cloudTimes.get(row.id);
                    if (cloudTime != null && cloudTime > row.updated_at) {
                        const index = operations.indexOf(row);
                        if (index >= 0) operations.splice(index, 1);
                        continue;
                    }
                    row.updated_at = repairTime++;
                    if (!row.deleted && row.data && row.data.lastModified !== undefined) row.data = { ...row.data, lastModified: row.updated_at };
                    uploadSizeBytes += getPayloadSize(row);
                }
            }
        };
        await repair('grid_transactions', txUpserts, forceUploadIds.transactions || []);
        await repair('grid_plans', planUpserts, forceUploadIds.plans || []);
        await repair('grid_plans', planDeletes);
        await repair('grid_categories', catUpserts);
        await repair('grid_categories', catDeletes);

        if (cycleStartDayLastModified > 0 && cycleStartDayLastModified <= lastSyncedAt) {
            const { data, error } = await supabase.from('grid_metadata').select('updated_at').eq('sync_id', config.syncId).maybeSingle();
            if (error) throw error;
            if (!data || data.updated_at <= cycleStartDayLastModified) {
                cycleStartDayLastModified = repairTime++;
                uploadSizeBytes += getPayloadSize({ cycleStartDay, updated_at: cycleStartDayLastModified });
            } else cycleStartDayLastModified = 0;
        }

        // Legacy imports have no trustworthy edit time. Cloud wins an ID collision;
        // otherwise the record gets a fresh timestamp so it can be uploaded safely.
        const uploadLegacy = async (table: string, records: any[], upserts: any[]) => {
            const legacy = records.filter(record => !record.lastModified);
            for (let offset = 0; offset < legacy.length; offset += 100) {
                const chunk = legacy.slice(offset, offset + 100);
                const { data, error } = await supabase.from(table).select('id').eq('sync_id', config.syncId).in('id', chunk.map(record => record.id));
                if (error) throw error;
                const cloudIds = new Set((data || []).map((row: any) => row.id));
                for (const record of chunk) if (!cloudIds.has(record.id)) upserts.push({
                    sync_id: config.syncId, id: record.id, data: record, updated_at: Date.now(), deleted: false,
                });
            }
        };
        await uploadLegacy('grid_transactions', transactions, txUpserts);
        await uploadLegacy('grid_plans', plans, planUpserts);

        // Bulk Upsert Transactions (Batched)
        await batchUpsert('grid_transactions', txUpserts);

        // Bulk Upsert Plans (Batched)
        await batchUpsert('grid_plans', [...planUpserts, ...planDeletes]);

        // Bulk Upsert Categories (Batched)
        await batchUpsert('grid_categories', [...catUpserts, ...catDeletes]);

        // 4. Upsert Metadata (only if changed)
        if (cycleStartDayLastModified > lastSyncedAt) {
             const metaPayload = {
                sync_id: config.syncId,
                cycle_start_day: cycleStartDay,
                updated_at: cycleStartDayLastModified
             };
             uploadSizeBytes += getPayloadSize(metaPayload);
             
             const { error } = await supabase.from('grid_metadata').upsert(metaPayload, { onConflict: 'sync_id' });
             if (error) throw error;
        }

        return { success: true, uploadSizeBytes };
    } catch (e: any) {
        const msg = (e.message || String(e)).toLowerCase();
        const isNetworkError = 
            msg.includes('network') || 
            msg.includes('fetch') || 
            msg.includes('connection') ||
            msg.includes('offline') ||
            msg.includes('load failed') ||
            (e.name === 'TypeError');

        if (isNetworkError) {
            console.warn("Sync paused: Network unavailable during push.");
        } else {
            console.error("Sync Push Error:", e);
        }
        return { success: false, uploadSizeBytes: 0 };
    }
};

/**
 * Merge Deltas into Local State
 */
export const mergeDeltas = (
    current: BackupData, 
    remote: { transactions: DBRow[], plans: DBRow[], categories: DBRow[], metadata: any }
): BackupData => {
    const nextTx = [...current.transactions];
    const nextPlans = [...current.plans];
    const nextCats = [...(current.categoryDefs || [])];
    const nextDeletedIds = { ...current.deletedIds };
    const nextTransactionDeletedIds = { ...(current.transactionDeletedIds || {}) };
    const nextPlanDeletedIds = { ...(current.planDeletedIds || {}) };
    const nextDeletedCategoryIds = { ...(current.deletedCategoryIds || {}) };
    const nextDeletedCategoryNames = { ...(current.deletedCategoryNames || {}) };
    let nextCycleDay = current.cycleStartDay;

    // Helper: Merge list
    const applyMerge = (list: any[], remoteRows: DBRow[], trackDeletion = true) => {
        remoteRows.forEach(row => {
            const remoteTs = row.updated_at;

            // Handle Deletion
            if (row.deleted) {
                const idx = list.findIndex(i => i.id === row.id);
                const localTs = idx === -1 ? 0 : (list[idx].lastModified || 0);

                // A newer local edit wins over an older remote tombstone. Do not
                // retain that losing tombstone, so the edit remains pushable.
                if (idx !== -1 && localTs > remoteTs) {
                    return;
                }

                const deletionMap = list === nextPlans ? nextPlanDeletedIds : nextTransactionDeletedIds;
                if (trackDeletion && (!deletionMap[row.id] || remoteTs > deletionMap[row.id])) {
                    deletionMap[row.id] = remoteTs;
                }
                if (idx !== -1) list.splice(idx, 1);
                return;
            }

            // Handle Update/Create
            const deletionMap = list === nextPlans ? nextPlanDeletedIds : nextTransactionDeletedIds;
            if (deletionMap[row.id] && deletionMap[row.id] > remoteTs) {
                return; // Local deletion is newer
            }

            const idx = list.findIndex(i => i.id === row.id);
            if (idx === -1) {
                list.push(row.data);
            } else {
                const localItem = list[idx];
                const localTs = localItem.lastModified || 0;
                if (remoteTs > localTs) {
                    list[idx] = row.data;
                }
            }
        });
    };

    if (remote.transactions) applyMerge(nextTx, remote.transactions);
    if (remote.plans) applyMerge(nextPlans, remote.plans);
    if (remote.categories) remote.categories.forEach(row => {
        if (row.deleted) {
            const idx = nextCats.findIndex(item => item.id === row.id);
            if (idx >= 0 && (nextCats[idx].lastModified || 0) > row.updated_at) return;
            nextDeletedCategoryIds[row.id] = Math.max(nextDeletedCategoryIds[row.id] || 0, row.updated_at);
            if (row.data?.name) nextDeletedCategoryNames[row.id] = row.data.name;
            if (idx >= 0) nextCats.splice(idx, 1);
        } else {
            if ((nextDeletedCategoryIds[row.id] || 0) >= row.updated_at) return;
            const idx = nextCats.findIndex(item => item.id === row.id);
            if (idx < 0) nextCats.push(row.data);
            else if (row.updated_at > (nextCats[idx].lastModified || 0)) nextCats[idx] = row.data;
        }
    });

    // Apply Metadata
    let nextMetadataTime = current.cycleStartDayLastModified || 0;
    if (remote.metadata && remote.metadata.updated_at > nextMetadataTime) {
        if (remote.metadata.cycle_start_day) {
            nextCycleDay = remote.metadata.cycle_start_day;
            nextMetadataTime = remote.metadata.updated_at;
        }
    }

    return {
        transactions: nextTx,
        plans: nextPlans,
        cycleStartDay: nextCycleDay,
        deletedIds: nextDeletedIds,
        transactionDeletedIds: nextTransactionDeletedIds,
        planDeletedIds: nextPlanDeletedIds,
        deletedCategoryIds: nextDeletedCategoryIds,
        deletedCategoryNames: nextDeletedCategoryNames,
        categoryDefs: nextCats,
        cycleStartDayLastModified: nextMetadataTime,
        lastModified: Date.now()
    };
};
