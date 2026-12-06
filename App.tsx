



import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Transaction, RecurringPlan, Frequency, FinancialSnapshot, SyncConfig, BackupData, SyncStatus, TransactionType, SortOption, CategoryDef, LanguageCode } from './types';
import TransactionGrid from './components/TransactionGrid';
import SummaryBar from './components/SummaryBar';
import AddTransactionModal from './components/AddTransactionModal';
import CalculatorSheet from './components/CalculatorSheet';
import PlanList from './components/PlanList';
import ConfirmModal from './components/ConfirmModal';
import SettingsModal from './components/SettingsModal';
import PeriodTransitionModal from './components/PeriodTransitionModal';
import FilterBar from './components/FilterBar';
import DesignDebugger, { DesignConfig } from './components/DesignDebugger';
import CategoryManager from './components/CategoryManager';
import DateRangeModal from './components/DateRangeModal';
import * as SupabaseService from './services/supabaseService';
import { APP_VERSION } from './version';
import { translations } from './translations';
import { validateBackup } from './services/backupValidation';
import { type CycleShift, addDateOnly, adjacentPeriodAnchor, calculateShiftedBillingPeriod, dateOnlyToLocalDate, createCycleShift, nextSavedCycleView, parseCycleShift, parseSavedCycleView, formatDateOnly, isDateOnlyAfter, todayDateOnly } from './services/dateOnly';
import { calculateCurrentBalance } from './services/financialState';
import { calculateProjectedBalance, getApproximateUnpaidExpenseOccurrences } from './services/projectedBalance';
import { LogicalClock, mergeLocalSnapshots, persistMergedSnapshot, readLocalSnapshot } from './services/localState';
import { evaluateArithmetic } from './services/safeArithmetic';
import { createAppliedTransaction, createExactTransactionFromPlan, createPartialTransaction, createPlannedPlan, createSkippedTransaction, getPlanRemaining, getMovedPlanAmounts, getPlanSpent, getProjectedPlanOccurrences } from './services/plannedPayments';
import { SyncWorkTracker } from './services/syncWorkTracker';

// --- Utility Functions ---

const generateId = () => Math.random().toString(36).substr(2, 9);

const addTime = (date: string | Date, freq: Frequency, count: number): Date => {
    const value = typeof date === 'string' ? date : formatDateOnly(date);
    return dateOnlyToLocalDate(addDateOnly(value, freq, count));
};

// --- Main Component ---

export default function App() {
  // --- State: Data ---
  const [transactions, setTransactions] = useState<Transaction[]>(() => {
    const saved = localStorage.getItem('transactions');
    let parsed: any[] = saved ? JSON.parse(saved) : [];
    // Data Migration: category string -> tags array AND backfill createdAt
    return parsed.map((t: any) => {
        const desc = t.name || t.description || 'Unknown';
        const { name, category, ...rest } = t;
        const tags = t.tags ? t.tags : (category ? [category] : []);
        // Backfill createdAt if missing. Use lastModified or now as fallback.
        const createdAt = t.createdAt || t.lastModified || Date.now();
        return { ...rest, description: desc, tags, createdAt };
    });
  });

  const [plans, setPlans] = useState<RecurringPlan[]>(() => {
    const saved = localStorage.getItem('plans');
    let parsed: any[] = saved ? JSON.parse(saved) : [];
    // Data Migration: category string -> tags array AND backfill createdAt
    return parsed.map((p: any) => {
        const desc = p.name || p.description || 'Unknown';
        const { name, category, ...rest } = p;
        const tags = p.tags ? p.tags : (category ? [category] : []);
        const createdAt = p.createdAt || p.lastModified || Date.now();
        return { ...rest, description: desc, tags, createdAt };
    });
  });

  const [cycleStartDay, setCycleStartDay] = useState<number>(() => {
      const saved = localStorage.getItem('cycleStartDay');
      return saved ? parseInt(saved, 10) : 1;
  });
  const [cycleStartDayLastModified, setCycleStartDayLastModified] = useState<number>(() => Number(localStorage.getItem('cycleStartDayLastModified') || 0));
  const [localResetAt, setLocalResetAt] = useState<number>(() => Number(localStorage.getItem('localResetAt') || 0));
  const logicalClock = useRef(new LogicalClock(Math.max(Number(localStorage.getItem('cycleStartDayLastModified') || 0), Number(localStorage.getItem('syncConfig') ? JSON.parse(localStorage.getItem('syncConfig')!).lastSyncedAt || 0 : 0))));
  const nextLogicalTime = () => logicalClock.current.next(
      stateRef.current?.syncConfig?.lastSyncedAt || 0,
      stateRef.current?.cycleStartDayLastModified || 0,
      ...[...(stateRef.current?.transactions || []), ...(stateRef.current?.plans || []), ...(stateRef.current?.categoryDefs || [])].map(item => item.lastModified || 0),
      ...Object.values(stateRef.current?.transactionDeletedIds || {}), ...Object.values(stateRef.current?.planDeletedIds || {}),
      ...Object.values(stateRef.current?.deletedCategoryIds || {})
  );

  const [deletedIds, setDeletedIds] = useState<{ [id: string]: number }>(() => {
      const saved = localStorage.getItem('deletedIds');
      return saved ? JSON.parse(saved) : {};
  });
  const [transactionDeletedIds, setTransactionDeletedIds] = useState<Record<string, number>>(() => JSON.parse(localStorage.getItem('transactionDeletedIds') || '{}'));
  const [planDeletedIds, setPlanDeletedIds] = useState<Record<string, number>>(() => JSON.parse(localStorage.getItem('planDeletedIds') || '{}'));
  const [deletedCategoryIds, setDeletedCategoryIds] = useState<Record<string, number>>(() => JSON.parse(localStorage.getItem('deletedCategoryIds') || '{}'));
  const [deletedCategoryNames, setDeletedCategoryNames] = useState<Record<string, string>>(() => JSON.parse(localStorage.getItem('deletedCategoryNames') || '{}'));
  const setLocalCycleStartDay = (day: number) => {
      setCycleStartDay(day);
      setCycleStartDayLastModified(nextLogicalTime());
  };

  // Persistent Category/Tag Definitions
  const [categoryDefs, setCategoryDefs] = useState<CategoryDef[]>(() => {
      const saved = localStorage.getItem('categoryDefs');
      if (saved) return JSON.parse(saved);

      // Migration: Convert old 'savedCategories' string array to CategoryDefs
      const oldSavedCats = localStorage.getItem('savedCategories');
      const cats: CategoryDef[] = [];
      const colors = ['slate', 'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose'];
      const now = Date.now();

      if (oldSavedCats) {
          const names: string[] = JSON.parse(oldSavedCats);
          names.forEach(name => {
              cats.push({
                  id: Math.random().toString(36).substr(2, 9),
                  name: name,
                  color: colors[Math.floor(Math.random() * colors.length)],
                  lastModified: now
              });
          });
      }
      return cats;
  });

  // --- State: Sync Config ---
  const [syncConfig, setSyncConfig] = useState<SyncConfig>(() => {
      const saved = localStorage.getItem('syncConfig');
      if (saved) return JSON.parse(saved);

      const envUrl = 'https://svfcmefotkyphvzhrkfj.supabase.co';
      const envKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN2ZmNtZWZvdGt5cGh2emhya2ZqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjQ1NzE5NDgsImV4cCI6MjA4MDE0Nzk0OH0.u0cIFe7TZa1h59bizfsl5qm9bwTUYmQ8pYXsadLbvWo';

      return { enabled: false, supabaseUrl: envUrl, supabaseKey: envKey, syncId: '', lastSyncedAt: 0 };
  });

  // --- State: UI ---
  const [isDarkMode, setIsDarkMode] = useState(() => {
      const saved = localStorage.getItem('theme');
      return saved ? saved === 'dark' : true;
  });

  const [language, setLanguage] = useState<LanguageCode>(() => {
      const saved = localStorage.getItem('language');
      return (saved as LanguageCode) || 'en';
  });

  // The viewed cycle, future or past, is remembered on this device until the person swipes back to today's cycle.
  const savedCycleView = useMemo(() => {
      try { return parseSavedCycleView(JSON.parse(localStorage.getItem('cycleView') || 'null')); } catch { return null; }
  }, []);
  const [viewDate, setViewDate] = useState<Date>(() => savedCycleView ? dateOnlyToLocalDate(savedCycleView.start) : new Date());
  const [today, setToday] = useState(() => todayDateOnly());
  // A shifted cycle is a one-cycle, device-local override of the configured start day; it is not synced.
  const [cycleShift, setCycleShift] = useState<CycleShift | null>(() => {
      try { return parseCycleShift(JSON.parse(localStorage.getItem('cycleShift') || 'null')); } catch { return null; }
  });
  useEffect(() => {
      try {
          if (cycleShift) localStorage.setItem('cycleShift', JSON.stringify(cycleShift));
          else localStorage.removeItem('cycleShift');
      } catch { /* storage unavailable: the shift only lasts for this session */ }
  }, [cycleShift]);
  useEffect(() => {
      if (cycleShift && today > cycleShift.end) setCycleShift(null);
  }, [cycleShift, today]);
  const shiftCycleTo = (date: Date) => {
      setCycleShift(createCycleShift(date, cycleStartDay, { start: snapshot.periodStart, end: snapshot.periodEnd }));
  };
  useEffect(() => {
      const now = new Date();
      const untilMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
      const timeout = window.setTimeout(() => setToday(todayDateOnly()), untilMidnight);
      return () => window.clearTimeout(timeout);
  }, [today]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCategoryManagerOpen, setIsCategoryManagerOpen] = useState(false);
  const [isDateFilterOpen, setIsDateFilterOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<Transaction | RecurringPlan | null>(null);
  const [showPlanned, setShowPlanned] = useState(true);
  const [showHistory, setShowHistory] = useState(true);

  // Global Filter/Sort State
  const [filterText, setFilterText] = useState('');
  const [sortOption, setSortOption] = useState<SortOption>('date_asc');
  const [filterStartDate, setFilterStartDate] = useState('');
  const [filterEndDate, setFilterEndDate] = useState('');

  // Design Debugger State
  const [showDesignDebug, setShowDesignDebug] = useState(false);
  const [designConfig, setDesignConfig] = useState<DesignConfig>({
      fontSize: 11,
      paddingY: 0.1,
      fontWeightDesc: 500,
      fontWeightAmount: 700,
      tracking: -0.05,
      pillRadius: 4
  });

  const [shiftCycleDialog, setShiftCycleDialog] = useState<{ isOpen: boolean, planId: string, newDate: Date, isPaid: boolean, actualAmount?: number } | null>(null);
  const [pendingSpendPlanId, setPendingSpendPlanId] = useState<string | null>(null);
  const [pendingActualAmount, setPendingActualAmount] = useState<{ planId: string, date: Date, isPaid: boolean, fromTransition?: boolean } | null>(null);
  const [transitionState, setTransitionState] = useState<{ isOpen: boolean, targetDate: Date, pendingItems: { plan: RecurringPlan, due: Date }[] } | null>(null);
  const [isClearDataConfirmOpen, setIsClearDataConfirmOpen] = useState(false);
  const [isClearingData, setIsClearingData] = useState(false);
  const [clearDataError, setClearDataError] = useState('');

  const [syncStatus, setSyncStatus] = useState<SyncStatus>('offline');
  const [syncStats, setSyncStats] = useState<{ up: number, down: number } | null>(null);
  const isSyncingRef = useRef(false);
  const syncWorkTrackerRef = useRef(new SyncWorkTracker());
  const syncForcePendingRef = useRef(false);
  const syncGeneratedFingerprintRef = useRef<string | null>(null);
  const isClearingDataRef = useRef(false);
  const clearDataSyncBlockedRef = useRef(false);
  const isFirstMount = useRef(true);

  // --- Effects: Persistence ---
  useEffect(() => {
      void persistMergedSnapshot(localStorage, { transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds, transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs, syncConfig, localResetAt }).then(merged => {
          if (JSON.stringify(merged.transactions) !== JSON.stringify(transactions)) setTransactions(merged.transactions as Transaction[]);
          if (JSON.stringify(merged.plans) !== JSON.stringify(plans)) setPlans(merged.plans as RecurringPlan[]);
          if (JSON.stringify(merged.categoryDefs) !== JSON.stringify(categoryDefs)) setCategoryDefs(merged.categoryDefs as CategoryDef[]);
          if (JSON.stringify(merged.transactionDeletedIds) !== JSON.stringify(transactionDeletedIds)) setTransactionDeletedIds(merged.transactionDeletedIds || {});
          if (JSON.stringify(merged.planDeletedIds) !== JSON.stringify(planDeletedIds)) setPlanDeletedIds(merged.planDeletedIds || {});
          if (JSON.stringify(merged.deletedCategoryIds) !== JSON.stringify(deletedCategoryIds)) setDeletedCategoryIds(merged.deletedCategoryIds || {});
          if (JSON.stringify(merged.deletedCategoryNames) !== JSON.stringify(deletedCategoryNames)) setDeletedCategoryNames(merged.deletedCategoryNames || {});
          if (JSON.stringify(merged.deletedIds) !== JSON.stringify(deletedIds)) setDeletedIds(merged.deletedIds || {});
          if (merged.cycleStartDay !== cycleStartDay) setCycleStartDay(merged.cycleStartDay);
          if (merged.cycleStartDayLastModified !== cycleStartDayLastModified) setCycleStartDayLastModified(merged.cycleStartDayLastModified || 0);
          if (JSON.stringify(merged.syncConfig) !== JSON.stringify(syncConfig)) setSyncConfig(merged.syncConfig as SyncConfig);
          if (merged.localResetAt !== localResetAt) setLocalResetAt(merged.localResetAt || 0);
      });
  }, [transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds, transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs, syncConfig, localResetAt]);
  useEffect(() => { localStorage.setItem('theme', isDarkMode ? 'dark' : 'light'); }, [isDarkMode]);
  useEffect(() => { localStorage.setItem('language', language); }, [language]);

  // --- Effects: Theme ---
  useEffect(() => {
      if (isDarkMode) document.documentElement.classList.add('dark');
      else document.documentElement.classList.remove('dark');
  }, [isDarkMode]);

  // --- Effect: Harvest Categories from History/Plans ---
  // Runs whenever transactions or plans change (including after a sync)
  useEffect(() => {
    const usedTags = new Set<string>();
    transactions.forEach(t => t.tags && t.tags.forEach(tag => usedTags.add(tag)));
    plans.forEach(p => p.tags && p.tags.forEach(tag => usedTags.add(tag)));

    setCategoryDefs(prev => {
        const newDefs = [...prev];
        let changed = false;
        const colors = ['slate', 'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose'];
        const now = nextLogicalTime();

        usedTags.forEach(tagName => {
            const normalized = tagName.trim();
            if (!normalized) return;

            // Check if exists (case insensitive)
            if (!newDefs.some(d => d.name.toLowerCase() === normalized.toLowerCase()) &&
                !Object.values(stateRef.current.deletedCategoryNames).some(name => name.toLowerCase() === normalized.toLowerCase())) {
                newDefs.push({
                    id: Math.random().toString(36).substr(2, 9),
                    name: normalized,
                    color: colors[Math.floor(Math.random() * colors.length)],
                    lastModified: now
                });
                changed = true;
            }
        });

        return changed ? newDefs : prev;
    });
  }, [transactions, plans]);

  // --- Sync Logic ---
  const stateRef = useRef({ transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds, transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs, syncConfig, localResetAt });
  // Keep the ref current during render so async sync continuations see the
  // latest committed state, rather than a snapshot from before a network wait.
  stateRef.current = { transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds, transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs, syncConfig, localResetAt };

  useEffect(() => {
      const onStorage = (event: StorageEvent) => {
          if (event.storageArea !== localStorage || !event.key || !(event.key in {
              transactions: 1, plans: 1, cycleStartDay: 1, cycleStartDayLastModified: 1, deletedIds: 1,
              transactionDeletedIds: 1, planDeletedIds: 1, deletedCategoryIds: 1, deletedCategoryNames: 1, categoryDefs: 1, syncConfig: 1, localResetAt: 1
          })) return;
          const current = stateRef.current;
          const merged = mergeLocalSnapshots(current, readLocalSnapshot(localStorage));
          setTransactions(merged.transactions as Transaction[]); setPlans(merged.plans as RecurringPlan[]);
          setCategoryDefs(merged.categoryDefs as CategoryDef[]); setCycleStartDay(merged.cycleStartDay);
          setCycleStartDayLastModified(merged.cycleStartDayLastModified || 0); setDeletedIds(merged.deletedIds || {});
          setTransactionDeletedIds(merged.transactionDeletedIds || {}); setPlanDeletedIds(merged.planDeletedIds || {});
          setDeletedCategoryIds(merged.deletedCategoryIds || {}); setDeletedCategoryNames(merged.deletedCategoryNames || {});
          if (merged.syncConfig) setSyncConfig(merged.syncConfig as SyncConfig);
          setLocalResetAt(merged.localResetAt || 0);
      };
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
  }, []);

  const triggerSync = useCallback(async (request: { localMutation?: boolean, force?: boolean } = {}) => {
      if (request.localMutation) syncWorkTrackerRef.current.markLocalWork();
      if (request.force && isSyncingRef.current) syncForcePendingRef.current = true;
      const currentConfig = stateRef.current.syncConfig;
      if (!currentConfig.enabled || !currentConfig.syncId) return;
      if (isSyncingRef.current) return;
      if (isClearingDataRef.current || clearDataSyncBlockedRef.current) return;

      // Check online status first to avoid "NetworkError" logs
      if (!navigator.onLine) {
          setSyncStatus('offline');
          return;
      }

      isSyncingRef.current = true;
      syncWorkTrackerRef.current.beginRun();
      setSyncStatus('syncing');
      setSyncStats(null);

      const lastSyncedAt = currentConfig.lastSyncedAt || 0;
      const syncStartTime = Date.now();

      let downSize = 0;
      let upSize = 0;
      let runSucceeded = false;
      let shouldResync = false;

      try {
          const sameSyncTarget = (a: SyncConfig, b: SyncConfig) =>
              a.enabled === b.enabled && a.syncId === b.syncId &&
              a.supabaseUrl === b.supabaseUrl && a.supabaseKey === b.supabaseKey;

          // 1. PULL
          const pullResult = await SupabaseService.pullChanges(currentConfig, lastSyncedAt);

          if (!sameSyncTarget(stateRef.current.syncConfig, currentConfig)) {
              shouldResync = true;
              return;
          }

          if (!pullResult.success) {
              if (!navigator.onLine) setSyncStatus('offline');
              else setSyncStatus('error');
              return;
          }

          // State may have changed while pullChanges was awaiting the network.
          const latestLocalState = stateRef.current;

          const remoteChanges = pullResult.changes;
          const localTransactionTimes = new Map(latestLocalState.transactions.map(item => [item.id, item.lastModified || 0]));
          const localPlanTimes = new Map(latestLocalState.plans.map(item => [item.id, item.lastModified || 0]));
          const forceUploadIds = {
              transactions: remoteChanges.transactions
                  .filter(row => row.deleted && (localTransactionTimes.get(row.id) || 0) > row.updated_at)
                  .map(row => row.id),
              plans: remoteChanges.plans
                  .filter(row => row.deleted && (localPlanTimes.get(row.id) || 0) > row.updated_at)
                  .map(row => row.id)
          };

          let mergedTransactions = latestLocalState.transactions;
          let mergedPlans = latestLocalState.plans;
          let mergedDeletedIds = latestLocalState.deletedIds;
          let mergedCategories = latestLocalState.categoryDefs;
          let mergedCycleDay = latestLocalState.cycleStartDay;

          downSize = remoteChanges.downloadSizeBytes || 0;
          const merged = SupabaseService.mergeDeltas(
              {
                  transactions: latestLocalState.transactions,
                  plans: latestLocalState.plans,
              cycleStartDay: latestLocalState.cycleStartDay,
              cycleStartDayLastModified: latestLocalState.cycleStartDayLastModified,
              deletedIds: latestLocalState.deletedIds,
              transactionDeletedIds: latestLocalState.transactionDeletedIds,
              planDeletedIds: latestLocalState.planDeletedIds,
              deletedCategoryIds: latestLocalState.deletedCategoryIds,
              deletedCategoryNames: latestLocalState.deletedCategoryNames,
                  categoryDefs: latestLocalState.categoryDefs,
                  lastModified: 0
              },
              remoteChanges
          );
          mergedTransactions = merged.transactions;
          mergedPlans = merged.plans;
          mergedDeletedIds = merged.deletedIds || {};
          mergedCategories = merged.categoryDefs || [];
          mergedCycleDay = merged.cycleStartDay;

          const hasChanges =
              mergedTransactions.length !== latestLocalState.transactions.length ||
              JSON.stringify(mergedTransactions) !== JSON.stringify(latestLocalState.transactions) ||
              JSON.stringify(mergedPlans) !== JSON.stringify(latestLocalState.plans) ||
              JSON.stringify(mergedCategories) !== JSON.stringify(latestLocalState.categoryDefs) ||
              JSON.stringify(mergedDeletedIds) !== JSON.stringify(latestLocalState.deletedIds) ||
              JSON.stringify(merged.transactionDeletedIds) !== JSON.stringify(latestLocalState.transactionDeletedIds) ||
              JSON.stringify(merged.planDeletedIds) !== JSON.stringify(latestLocalState.planDeletedIds) ||
              JSON.stringify(merged.deletedCategoryIds) !== JSON.stringify(latestLocalState.deletedCategoryIds) ||
              JSON.stringify(merged.deletedCategoryNames) !== JSON.stringify(latestLocalState.deletedCategoryNames) ||
              merged.cycleStartDayLastModified !== latestLocalState.cycleStartDayLastModified ||
              mergedCycleDay !== latestLocalState.cycleStartDay;

          if (hasChanges) {
              syncGeneratedFingerprintRef.current = JSON.stringify([
                  mergedTransactions, mergedPlans, mergedCycleDay, merged.cycleStartDayLastModified,
                  mergedDeletedIds, merged.transactionDeletedIds, merged.planDeletedIds,
                  merged.deletedCategoryIds, merged.deletedCategoryNames, mergedCategories
              ]);
              setTransactions(mergedTransactions);
              setPlans(mergedPlans);
              setCategoryDefs(mergedCategories);
              setCycleStartDay(mergedCycleDay);
              setDeletedIds(mergedDeletedIds);
              setTransactionDeletedIds(merged.transactionDeletedIds || {});
              setPlanDeletedIds(merged.planDeletedIds || {});
              setDeletedCategoryIds(merged.deletedCategoryIds || {});
              setDeletedCategoryNames(merged.deletedCategoryNames || {});
              setCycleStartDayLastModified(merged.cycleStartDayLastModified || 0);
          }

          // Make this merged state visible to any code that reads the ref
          // before React runs the next passive effect.
          stateRef.current = {
              ...latestLocalState,
              transactions: mergedTransactions,
              plans: mergedPlans,
              deletedIds: mergedDeletedIds,
              transactionDeletedIds: merged.transactionDeletedIds || latestLocalState.transactionDeletedIds,
              planDeletedIds: merged.planDeletedIds || latestLocalState.planDeletedIds,
              deletedCategoryIds: merged.deletedCategoryIds || latestLocalState.deletedCategoryIds,
              deletedCategoryNames: merged.deletedCategoryNames || latestLocalState.deletedCategoryNames,
              cycleStartDayLastModified: merged.cycleStartDayLastModified || latestLocalState.cycleStartDayLastModified,
              categoryDefs: mergedCategories,
              cycleStartDay: mergedCycleDay
          };

          // 2. PUSH
          // Use merged data (or current if no merge) for push to ensure we are up to date
          const { success, uploadSizeBytes } = await SupabaseService.pushChanges(
              currentConfig,
              mergedTransactions,
              mergedPlans,
              mergedCategories,
              mergedDeletedIds,
              mergedCycleDay,
              lastSyncedAt,
              forceUploadIds,
              merged.transactionDeletedIds || latestLocalState.transactionDeletedIds,
              merged.planDeletedIds || latestLocalState.planDeletedIds,
              merged.deletedCategoryIds || latestLocalState.deletedCategoryIds,
              merged.cycleStartDayLastModified || latestLocalState.cycleStartDayLastModified,
              merged.deletedCategoryNames || latestLocalState.deletedCategoryNames
          );

          upSize = uploadSizeBytes;

          // Do not let an in-flight request for an old sync ID advance the
          // watermark for a newly selected sync target.
          if (!sameSyncTarget(stateRef.current.syncConfig, currentConfig)) {
              shouldResync = true;
              return;
          }

          if (success) {
            runSucceeded = true;
            // Keep changes stamped in the same millisecond as sync start
            // eligible for a follow-up push (push uses a strict > filter).
            const completedThrough = Math.max(lastSyncedAt, syncStartTime - 1);
            setSyncConfig(prev => sameSyncTarget(prev, currentConfig)
                ? { ...prev, lastSyncedAt: completedThrough }
                : prev);
            setSyncStats({ up: upSize, down: downSize });
          } else {
             // If push failed but not thrown (handled in service), check online
             if (!navigator.onLine) setSyncStatus('offline');
             else setSyncStatus('error');
          }
      } catch (e) {
          console.error("Sync loop error", e);
          setSyncStatus('error');
      } finally {
          isSyncingRef.current = false;
          const rerun = syncWorkTrackerRef.current.needsFollowUp(runSucceeded, syncForcePendingRef.current, shouldResync);
          syncForcePendingRef.current = false;
          if (runSucceeded && !rerun) setSyncStatus('synced');
          if (rerun) window.setTimeout(() => triggerSync(), 0);
      }
  }, []);

  useEffect(() => {
      if (syncConfig.supabaseUrl && syncConfig.supabaseKey) {
          SupabaseService.initSupabase(syncConfig.supabaseUrl, syncConfig.supabaseKey, syncConfig.syncId);
          if (syncConfig.enabled) triggerSync({ force: true });
      } else {
          setSyncStatus('offline');
      }
  }, [syncConfig.enabled, syncConfig.supabaseUrl, syncConfig.supabaseKey, syncConfig.syncId, triggerSync]);

  useEffect(() => {
      if (isFirstMount.current) { isFirstMount.current = false; return; }
      if (!syncConfig.enabled) return;
      const fingerprint = JSON.stringify([
          transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds,
          transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs
      ]);
      if (syncGeneratedFingerprintRef.current === fingerprint) {
          syncGeneratedFingerprintRef.current = null;
          return;
      }
      syncGeneratedFingerprintRef.current = null;
      if (navigator.onLine) triggerSync({ localMutation: true });
      else setSyncStatus('offline');
  }, [transactions, plans, cycleStartDay, cycleStartDayLastModified, deletedIds, transactionDeletedIds, planDeletedIds, deletedCategoryIds, deletedCategoryNames, categoryDefs, triggerSync, syncConfig.enabled]);

  useEffect(() => {
      const handleVisibilityChange = () => {
          if (document.visibilityState === 'visible' && syncConfig.enabled) {
              if (navigator.onLine) triggerSync();
              else setSyncStatus('offline');
          }
      };
      const handleOnline = () => triggerSync();
      const handleOffline = () => setSyncStatus('offline');
      document.addEventListener('visibilitychange', handleVisibilityChange);
      window.addEventListener('focus', handleVisibilityChange);
      // Also listen for online/offline events
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);

      return () => {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
          window.removeEventListener('focus', handleVisibilityChange);
          window.removeEventListener('online', handleOnline);
          window.removeEventListener('offline', handleOffline);
      };
  }, [syncConfig.enabled, triggerSync]);

  const snapshotPeriodStart = formatDateOnly(calculateShiftedBillingPeriod(viewDate, cycleStartDay, cycleShift).start);
  useEffect(() => {
      const current = calculateShiftedBillingPeriod(dateOnlyToLocalDate(today), cycleStartDay, cycleShift);
      const saved = nextSavedCycleView(snapshotPeriodStart, current);
      try {
          if (saved) localStorage.setItem('cycleView', JSON.stringify(saved));
          else localStorage.removeItem('cycleView');
      } catch { /* storage unavailable: the view only lasts for this session */ }
  }, [snapshotPeriodStart, today, cycleStartDay, cycleShift]);

  const planSpentById = useMemo(() => {
    const spent: Record<string, number> = {};
    plans.forEach(plan => { const amount = getPlanSpent(plan, transactions); if (amount > 0) spent[plan.id] = amount; });
    return spent;
  }, [plans, transactions]);

  const snapshot: FinancialSnapshot = useMemo(() => {
    const currentBalance = calculateCurrentBalance(transactions);
    const { start: periodStart, end: periodEnd } = calculateShiftedBillingPeriod(viewDate, cycleStartDay, cycleShift);
    const periodStartDate = formatDateOnly(periodStart);
    const periodEndDate = formatDateOnly(periodEnd);

    let upcomingIncome = 0;
    let upcomingExpenses = 0;
    let upcomingExpensesMax = 0;
    const projectedOccurrences: { amount: number; type: 'income' | 'expense'; approximateUpperAmount?: number }[] = [];

    // Partial spends already reduced Current; only what is left of the next occurrence is still upcoming.
    plans.forEach(plan => getProjectedPlanOccurrences(plan, periodStartDate, periodEndDate, planSpentById[plan.id]).forEach(({ amount, type, approximateUpperAmount }) => {
        projectedOccurrences.push({ amount, type, approximateUpperAmount });
        if (type === 'income') upcomingIncome += amount;
        else {
            upcomingExpenses += amount;
            upcomingExpensesMax += approximateUpperAmount ?? amount;
        }
    }));

    const uncertainTransactions = getApproximateUnpaidExpenseOccurrences(transactions, periodStartDate, periodEndDate);
    projectedOccurrences.push(...uncertainTransactions);
    uncertainTransactions.forEach(transaction => {
        upcomingExpenses += transaction.amount;
        upcomingExpensesMax += transaction.approximateUpperAmount ?? transaction.amount;
    });

    return { currentBalance, ...calculateProjectedBalance(currentBalance, projectedOccurrences), upcomingIncome, upcomingExpenses, upcomingExpensesMax, periodStart, periodEnd };
  }, [transactions, plans, planSpentById, cycleStartDay, cycleShift, viewDate, today]);

  const handleClearDataRequest = () => {
      setIsClearDataConfirmOpen(true);
  };

  const performClearData = async () => {
      setClearDataError('');
      const currentConfig = stateRef.current.syncConfig;
      if (currentConfig.enabled) {
          if (!currentConfig.syncId || !currentConfig.supabaseUrl || !currentConfig.supabaseKey) {
              setClearDataError('Cloud clear failed: sync is not fully configured. Your local data is unchanged.');
              return;
          }
          if (!navigator.onLine) {
              setSyncStatus('offline');
              setClearDataError('You are offline. Cloud data was not deleted, and your local data is unchanged. Reconnect and retry.');
              return;
          }
          if (isSyncingRef.current) {
              setClearDataError('A sync is still in progress. Wait for it to finish, then retry. Your data is unchanged.');
              return;
          }
          isClearingDataRef.current = true;
          clearDataSyncBlockedRef.current = true;
          setIsClearingData(true);
          SupabaseService.initSupabase(currentConfig.supabaseUrl, currentConfig.supabaseKey, currentConfig.syncId);
          const result = await SupabaseService.clearSyncData(currentConfig);
          isClearingDataRef.current = false;
          setIsClearingData(false);
          const latestConfig = stateRef.current.syncConfig;
          const sameTarget = latestConfig.enabled && latestConfig.syncId === currentConfig.syncId &&
              latestConfig.supabaseUrl === currentConfig.supabaseUrl && latestConfig.supabaseKey === currentConfig.supabaseKey;
          if (!result.success || !sameTarget) {
              setSyncStatus('error');
              setClearDataError(result.success
                  ? 'Sync settings changed before clear completed. The selected local data is unchanged; verify the previous sync partition and retry.'
                  : 'Cloud clear did not complete. Some remote records may already be tombstoned. Your local data is unchanged; retry to finish clearing.');
              return;
          }
          clearDataSyncBlockedRef.current = false;
      }
      setTransactions([]);
      setPlans([]);
      setDeletedIds({});
      setTransactionDeletedIds({});
      setPlanDeletedIds({});
      setDeletedCategoryIds({});
      setDeletedCategoryNames({});
      setCategoryDefs([]); // Reset Categories too
      setLocalResetAt(nextLogicalTime());
      setLocalCycleStartDay(1);
      setCycleShift(null);
      setSyncConfig(prev => ({ ...prev, lastSyncedAt: 0 }));
      setIsClearDataConfirmOpen(false);
      setClearDataError('');
  };

  const handleAddMockData = () => {
      const newTxs: Transaction[] = [];
      const newPlans: RecurringPlan[] = [];
      const now = nextLogicalTime();
      const mockCats = ['Food', 'Transport', 'Housing', 'Utilities'];

      // Add Mock categories if they don't exist
      const newCatDefs = [...categoryDefs];
      const colors = ['red', 'blue', 'green', 'amber'];
      mockCats.forEach((name, i) => {
          if (!newCatDefs.find(c => c.name === name)) {
              newCatDefs.push({ id: generateId(), name, color: colors[i], lastModified: now });
          }
      });
      setCategoryDefs(newCatDefs);

      for (let i = 0; i < 200; i++) {
          const type = Math.random() > 0.7 ? 'income' : 'expense';
          const desc = `Mock ${type === 'income' ? 'Income' : 'Expense'} ${i}`;
          const cat = mockCats[Math.floor(Math.random() * mockCats.length)];
          newTxs.push({
              id: generateId(),
              date: formatDateOnly(new Date(Date.now() - Math.random() * 31536000000)),
              description: desc,
              amount: parseFloat((Math.random() * 1000).toFixed(2)),
              type: type,
              tags: [cat],
              isPaid: true,
              lastModified: now,
              createdAt: now - Math.floor(Math.random() * 100000)
          });
          newPlans.push({
              id: generateId(),
              description: `Plan ${desc}`,
              amount: parseFloat((Math.random() * 500).toFixed(2)),
              type: type,
              frequency: Frequency.MONTHLY,
              startDate: formatDateOnly(new Date(Date.now() + Math.random() * 31536000000)),
              occurrencesGenerated: 0,
              tags: [cat],
              maxOccurrences: Math.random() > 0.8 ? 12 : undefined,
              lastModified: now,
              createdAt: now - Math.floor(Math.random() * 100000)
          });
      }
      setTransactions(prev => [...prev, ...newTxs]);
      setPlans(prev => [...prev, ...newPlans]);
      alert("Added 200 mock transactions and 200 mock plans.");
  };

  const handleExportData = () => {
    const data = {
        transactions,
        plans,
        cycleStartDay,
        deletedIds,
        transactionDeletedIds,
        planDeletedIds,
        deletedCategoryIds,
        deletedCategoryNames,
        cycleStartDayLastModified,
        categoryDefs,
        exportDate: new Date().toISOString(),
        version: 1
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `grid-finance-backup-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportData = async (file: File) => {
    let cloudImportLocked = false;
    let importApplied = false;
    try {
        const text = await file.text();
        let imported = validateBackup(JSON.parse(text));
        if (window.confirm(`Found ${imported.transactions.length} transactions and ${imported.plans.length} plans. This will OVERWRITE your current local data. Continue?`)) {
            if (imported.categoryDefs !== undefined) {
                const definedNames = new Set(imported.categoryDefs.map(category => category.name.trim().toLowerCase()));
                const suppressedNames = new Set(Object.values(imported.deletedCategoryNames || {}).map(name => name.toLowerCase()));
                const omittedTags = new Set([...imported.transactions, ...imported.plans].flatMap(item => item.tags || [])
                    .map(name => name.trim()).filter(name => name && !definedNames.has(name.toLowerCase()) && !suppressedNames.has(name.toLowerCase())));
                for (const name of omittedTags) {
                    const id = `restore-omitted:${generateId()}`;
                    imported.deletedCategoryIds![id] = nextLogicalTime();
                    imported.deletedCategoryNames![id] = name;
                }
            }
            const currentConfig = stateRef.current.syncConfig;
            if (currentConfig.enabled) {
                if (!currentConfig.syncId || !currentConfig.supabaseUrl || !currentConfig.supabaseKey) {
                    alert('Import failed: cloud sync is enabled but not fully configured. Your local data was not changed.');
                    return;
                }
                if (isSyncingRef.current) {
                    alert('Import is waiting for the active sync to finish. Retry the import afterward. Your data was not changed.');
                    return;
                }
                isSyncingRef.current = true;
                cloudImportLocked = true;
                const reconciliation = await SupabaseService.reconcileImportedBackup(currentConfig, imported);
                if (!reconciliation.success || !reconciliation.backup) {
                    alert('Import failed: cloud reconciliation did not complete. Your local data was not changed; cloud changes may be partial. Retry the import while online.');
                    return;
                }
                imported = reconciliation.backup as typeof imported;
            } else {
                const localRestore = await SupabaseService.reconcileImportedBackup(currentConfig, imported);
                if (!localRestore.success || !localRestore.backup) {
                    alert('Import failed. Your local data was not changed.');
                    return;
                }
                imported = localRestore.backup as typeof imported;
            }
            const importedResetAt = nextLogicalTime();
            syncGeneratedFingerprintRef.current = JSON.stringify([
                imported.transactions, imported.plans, imported.cycleStartDay,
                imported.cycleStartDayLastModified || 0, imported.deletedIds,
                imported.transactionDeletedIds || {}, imported.planDeletedIds || {},
                imported.deletedCategoryIds || {}, imported.deletedCategoryNames || {}, imported.categoryDefs || []
            ]);
            setLocalResetAt(importedResetAt);
            setTransactions(imported.transactions);
            setPlans(imported.plans);
            setCycleStartDay(imported.cycleStartDay);
            setCycleShift(null);
            setDeletedIds(imported.deletedIds);
            setTransactionDeletedIds(imported.transactionDeletedIds || {});
            setPlanDeletedIds(imported.planDeletedIds || {});
            setDeletedCategoryIds(imported.deletedCategoryIds || {});
            setDeletedCategoryNames(imported.deletedCategoryNames || {});
            setCycleStartDayLastModified(imported.cycleStartDayLastModified || 0);
            setCategoryDefs(imported.categoryDefs || []);
            setSyncConfig(prev => ({ ...prev, lastSyncedAt: 0 }));
            stateRef.current = {
                ...stateRef.current,
                transactions: imported.transactions,
                plans: imported.plans,
                cycleStartDay: imported.cycleStartDay,
                cycleStartDayLastModified: imported.cycleStartDayLastModified || 0,
                deletedIds: imported.deletedIds,
                transactionDeletedIds: imported.transactionDeletedIds || {},
                planDeletedIds: imported.planDeletedIds || {},
                deletedCategoryIds: imported.deletedCategoryIds || {},
                deletedCategoryNames: imported.deletedCategoryNames || {},
                categoryDefs: imported.categoryDefs || [],
                syncConfig: { ...currentConfig, lastSyncedAt: 0 },
                localResetAt: importedResetAt,
            };
            importApplied = true;
            setIsSettingsOpen(false);
            alert(currentConfig.enabled ? 'Import successful and cloud state reconciled.' : 'Import successful.');
        }
    } catch (e) {
        alert("Import failed: the file is not a valid GridFinance backup or contains invalid data. Your data was not changed.");
    } finally {
        if (cloudImportLocked) {
            isSyncingRef.current = false;
            if (importApplied) syncForcePendingRef.current = false;
        }
    }
  };

  const handleSaveSyncConfig = (newConfig: SyncConfig) => {
    if (newConfig.syncId !== syncConfig.syncId) {
        setLocalResetAt(nextLogicalTime());
        setTransactions([]);
        setPlans([]);
        setDeletedIds({});
        setLocalCycleStartDay(1);
        setCycleShift(null);
    }
    setSyncConfig(newConfig);
  };

  const handleSaveData = (data: any) => {
    const now = nextLogicalTime();
    const finalDescription = data.description?.trim() || 'Unknown';
    // Expecting data.tags as string[]
    const finalTags: string[] = Array.isArray(data.tags) ? data.tags : [];

    // Auto-create category if new (Fallback behavior, user can manage later)
    // Scan new tags, if not in categoryDefs, add them
    if (finalTags.length > 0) {
        setCategoryDefs(prev => {
            const newDefs = [...prev];
            let changed = false;
            const colors = ['slate', 'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose'];

            finalTags.forEach(tagName => {
                 if (!newDefs.some(c => c.name.toLowerCase() === tagName.toLowerCase())) {
                    newDefs.push({
                        id: generateId(),
                        name: tagName,
                        color: colors[Math.floor(Math.random() * colors.length)],
                        lastModified: now
                    });
                    changed = true;
                }
            });
            return changed ? newDefs : prev;
        });
    }

    if (editingItem) {
        const isPlan = 'frequency' in editingItem;
        if (isPlan) {
            if (data.isPlanned) {
                const { approximateUpperAmount: _oldRange, ...planWithoutRange } = editingItem;
                const updatedPlan = {
                    ...planWithoutRange,
                    description: finalDescription, amount: data.amount, type: data.type, tags: finalTags,
                    ...(data.approximateUpperAmount === undefined ? {} : { approximateUpperAmount: data.approximateUpperAmount }),
                    startDate: data.date, frequency: data.frequency, maxOccurrences: data.maxOccurrences,
                    createdAt: editingItem.createdAt || now,
                    lastModified: now
                } as RecurringPlan;
                setPlans(prev => prev.map(p => p.id === editingItem.id ? updatedPlan : p));
            } else {
                const actual = createExactTransactionFromPlan({
                    id: generateId(), date: data.date, description: finalDescription, amount: data.amount,
                    type: data.type, tags: finalTags,
                    createdAt: editingItem.createdAt || now, lastModified: now
                });
                setPlanDeletedIds(prev => ({ ...prev, [editingItem.id]: now }));
                setPlans(prev => prev.filter(p => p.id !== editingItem.id));
                setTransactions(prev => [actual, ...prev]);
            }
        } else {
            if (data.isPlanned) {
                const plan = createPlannedPlan({
                    id: generateId(), description: finalDescription, amount: data.amount,
                    type: data.type, frequency: data.frequency,
                    maxOccurrences: data.maxOccurrences, tags: finalTags, date: data.date,
                    approximateUpperAmount: data.approximateUpperAmount,
                    createdAt: editingItem.createdAt || now, lastModified: now
                });
                setTransactionDeletedIds(prev => ({ ...prev, [editingItem.id]: now }));
                setTransactions(prev => prev.filter(t => t.id !== editingItem.id));
                setPlans(prev => [...prev, plan]);
            } else {
                const { approximateUpperAmount: _discardedRange, ...exactTransaction } = editingItem;
                const updatedTx = {
                    ...exactTransaction,
                    description: finalDescription, amount: data.amount, type: data.type, tags: finalTags, date: data.date,
                    createdAt: editingItem.createdAt || now,
                    lastModified: now
                } as Transaction;
                setTransactions(prev => prev.map(t => t.id === editingItem.id ? updatedTx : t));
            }
        }
        setEditingItem(null);
    } else {
        if (data.kind === 'single') {
            const newTx: Transaction = {
                id: generateId(), date: data.date, description: finalDescription, amount: data.amount,
                type: data.type, tags: finalTags, isPaid: true,
                createdAt: now,
                lastModified: now
            };
            setTransactions(prev => [newTx, ...prev]);
        } else if (data.kind === 'plan') {
            const count = data.maxOccurrences || 1;
            const finalPlanAmount = data.isLoan ? (data.amount / count) : data.amount;
            const finalPlanStartDate = data.isLoan ? (data.planStartDate || data.date) : data.date;

            const newPlan: RecurringPlan = {
                id: generateId(), description: finalDescription,
                amount: finalPlanAmount,
                ...(data.approximateUpperAmount === undefined ? {} : { approximateUpperAmount: data.isLoan ? data.approximateUpperAmount / count : data.approximateUpperAmount }),
                type: data.type,
                frequency: data.frequency, startDate: finalPlanStartDate, occurrencesGenerated: 0, tags: finalTags,
                maxOccurrences: data.maxOccurrences,
                createdAt: now,
                lastModified: now
            };
            setPlans(prev => [...prev, newPlan]);

            if (data.isLoan) {
                const totalAmount = data.amount;
                const reverseType = data.type === 'expense' ? 'income' : 'expense';

                const principalTx: Transaction = {
                    id: generateId(),
                    date: data.date,
                    description: `Loan Principal: ${finalDescription}`,
                    amount: totalAmount,
                    type: reverseType,
                    tags: finalTags,
                    isPaid: true,
                    createdAt: now,
                    lastModified: now
                };
                setTransactions(prev => [principalTx, ...prev]);
            }
        }
    }
  };

  const executePlanApplication = (planId: string, applyDate: Date, isPaid = true, actualAmount?: number, asSkip = false) => {
    const plan = plans.find(p => p.id === planId);
    if (!plan) return;
    const now = nextLogicalTime();
    const dateStr = applyDate.getFullYear() + '-' + String(applyDate.getMonth() + 1).padStart(2, '0') + '-' + String(applyDate.getDate()).padStart(2, '0');

    const spent = planSpentById[planId];
    const finalAmount = actualAmount ?? (spent ? getPlanRemaining(plan, spent).amount : plan.amount);
    const newTx = asSkip ? createSkippedTransaction(plan, dateStr, now) : createAppliedTransaction(plan, dateStr, isPaid, now, now, finalAmount);
    setTransactions(prev => [newTx, ...prev]);

    if (plan.frequency === Frequency.ONE_TIME) {
        setPlanDeletedIds(prev => ({ ...prev, [planId]: now }));
        setPlans(prev => prev.filter(p => p.id !== planId));
    } else {
        setPlans(prev => prev.map(p => p.id === planId ? { ...p, occurrencesGenerated: p.occurrencesGenerated + 1, lastModified: now } : p));
    }
  };

  const handleSwipeCycle = (direction: 'previous' | 'next') => {
    setViewDate(adjacentPeriodAnchor({ start: snapshot.periodStart, end: snapshot.periodEnd }, direction));
  };

  const handleUpdateBillingDate = (newDate: Date) => {
    const currentPeriod = snapshot;
    if (newDate > currentPeriod.periodStart) {
        const pending: { plan: RecurringPlan, due: Date }[] = [];
        const today = new Date(); today.setHours(0,0,0,0);
        plans.forEach(plan => {
             const nextDate = addTime(plan.startDate, plan.frequency, plan.occurrencesGenerated);
             nextDate.setHours(0,0,0,0);
             const isMaxed = plan.maxOccurrences ? plan.occurrencesGenerated >= plan.maxOccurrences : false;
             if (!isMaxed && nextDate >= currentPeriod.periodStart && nextDate <= currentPeriod.periodEnd) {
                 pending.push({ plan, due: nextDate });
             }
             else if (!isMaxed && nextDate < currentPeriod.periodStart) {
                 pending.push({ plan, due: nextDate });
             }
        });

        if (pending.length > 0) {
            setTransitionState({ isOpen: true, targetDate: newDate, pendingItems: pending });
            return;
        }
    }
    shiftCycleTo(newDate);
    setViewDate(newDate);
  };

  const handleResolveTransitionItem = (planId: string, action: 'move' | 'paid' | 'cancel') => {
      if (!transitionState) return;
      const { targetDate } = transitionState;
      const item = transitionState.pendingItems.find(i => i.plan.id === planId);
      if (!item) return;
      const now = nextLogicalTime();
      let removeFromTransition = true;

      if (action === 'paid') {
          const currentPlan = plans.find(p => p.id === planId);
          if (currentPlan?.approximateUpperAmount !== undefined) {
              setPendingActualAmount({ planId, date: item.due, isPaid: true, fromTransition: true });
              removeFromTransition = false;
          }
          else executePlanApplication(planId, item.due, true);
      }
      else if (action === 'cancel') {
          const plan = plans.find(p => p.id === planId);
          if (plan) {
             if (plan.frequency === Frequency.ONE_TIME) deletePlan(planId);
             else setPlans(prev => prev.map(p => p.id === planId ? { ...p, occurrencesGenerated: p.occurrencesGenerated + 1, lastModified: now } : p));
          }
      } else if (action === 'move') {
          const plan = plans.find(p => p.id === planId);
          if (plan) {
              // Partial spends stay with the old occurrence (already in Current); move only what's left.
              const moved = getMovedPlanAmounts(plan, transactions);
              const newDateStr = targetDate.getFullYear() + '-' + String(targetDate.getMonth() + 1).padStart(2, '0') + '-' + String(targetDate.getDate()).padStart(2, '0');
              if (plan.frequency === Frequency.ONE_TIME) {
                  if (!moved) deletePlan(planId);
                  else setPlans(prev => prev.map(p => {
                      if (p.id !== planId) return p;
                      const { approximateUpperAmount: _previousMax, ...rest } = p;
                      return { ...rest, ...moved, startDate: newDateStr, lastModified: now };
                  }));
              } else {
                  setPlans(prev => prev.map(p => p.id === planId ? { ...p, occurrencesGenerated: p.occurrencesGenerated + 1, lastModified: now } : p));
                  if (moved) {
                      const newPlan: RecurringPlan = {
                          id: generateId(), description: plan.description, ...moved, type: plan.type,
                          frequency: Frequency.ONE_TIME, startDate: newDateStr, occurrencesGenerated: 0, tags: plan.tags,
                          createdAt: now,
                          lastModified: now
                      };
                      setPlans(prev => [...prev, newPlan]);
                  }
              }
          }
      }

      if (removeFromTransition) setTransitionState(prev => {
          if (!prev) return null;
          return { ...prev, pendingItems: prev.pendingItems.filter(i => i.plan.id !== planId) };
      });
  };

  const handleFinishTransition = () => {
      if (transitionState) {
          shiftCycleTo(transitionState.targetDate);
          setViewDate(transitionState.targetDate);
          setTransitionState(null);
      }
  };

  const requestPlanApplication = (planId: string, newDate: Date, isPaid = true, actualAmount?: number) => {
    const plan = plans.find(p => p.id === planId);
    if (!plan) return;
    const currentPeriodEnd = new Date(snapshot.periodEnd); currentPeriodEnd.setHours(23, 59, 59, 999);
    const nextPeriodEnd = calculateShiftedBillingPeriod(adjacentPeriodAnchor({ start: snapshot.periodStart, end: snapshot.periodEnd }, 'next'), cycleStartDay, cycleShift).end;

    if (newDate > nextPeriodEnd) { alert(`Too far: ${newDate.toLocaleDateString()}`); return; }
    if (newDate > currentPeriodEnd) { setShiftCycleDialog({ isOpen: true, planId, newDate, isPaid, actualAmount }); }
    else { executePlanApplication(planId, newDate, isPaid, actualAmount); }
  };

  const beginPlanApplication = (planId: string, date: Date, isPaid = true) => {
    const plan = plans.find(p => p.id === planId);
    if (!plan) return;
    if (plan.approximateUpperAmount !== undefined && plan.type === 'expense') {
      setPendingActualAmount({ planId, date, isPaid });
      return;
    }
    requestPlanApplication(planId, date, isPaid);
  };

  const handleActualAmount = (value: string): boolean => {
    if (!pendingActualAmount) return true;
    try {
      const actualAmount = evaluateArithmetic(value);
      if (!Number.isFinite(actualAmount) || actualAmount < 0) {
        alert('Enter a valid non-negative actual amount.');
        return false;
      }
      const pending = pendingActualAmount;
      setPendingActualAmount(null);
      if (pending.fromTransition) executePlanApplication(pending.planId, pending.date, pending.isPaid, actualAmount);
      else requestPlanApplication(pending.planId, pending.date, pending.isPaid, actualAmount);
      if (pending.fromTransition) setTransitionState(prev => prev ? { ...prev, pendingItems: prev.pendingItems.filter(item => item.plan.id !== pending.planId) } : null);
      return true;
    } catch {
      // CalculatorSheet only returns expressions accepted by the shared safe arithmetic parser.
      alert('Enter a valid non-negative actual amount.');
      return false;
    }
  };

  const handleSpendAmount = (value: string): boolean => {
    const plan = plans.find(p => p.id === pendingSpendPlanId);
    if (!plan) { setPendingSpendPlanId(null); return true; }
    try {
      const amount = evaluateArithmetic(value);
      if (!Number.isFinite(amount) || amount <= 0) {
        alert('Enter a valid positive amount.');
        return false;
      }
      const now = nextLogicalTime();
      setTransactions(prev => [createPartialTransaction(plan, { id: generateId(), date: todayDateOnly(), amount, now }), ...prev]);
      setPendingSpendPlanId(null);
      return true;
    } catch {
      alert('Enter a valid positive amount.');
      return false;
    }
  };

  const handleApplyPlanNow = (planId: string) => {
    const plan = plans.find(p => p.id === planId);
    if (!plan) return;
    if (plan.maxOccurrences && plan.occurrencesGenerated >= plan.maxOccurrences) { alert("Max payments reached."); return; }
    const newDate = addTime(plan.startDate, plan.frequency, plan.occurrencesGenerated); newDate.setHours(0,0,0,0);
    beginPlanApplication(planId, newDate);
  };

  const deleteTransaction = (id: string) => {
    const now = nextLogicalTime();
    const txToDelete = transactions.find(t => t.id === id);
    if (txToDelete && txToDelete.relatedPlanId) {
        setPlans(prev => prev.map(p => {
            if (p.id === txToDelete.relatedPlanId) return { ...p, occurrencesGenerated: Math.max(0, p.occurrencesGenerated - 1), lastModified: now };
            return p;
        }));
    }
    setTransactionDeletedIds(prev => ({ ...prev, [id]: now }));
    setTransactions(prev => prev.filter(t => t.id !== id));
  };

  const deletePlan = (id: string) => {
      setPlanDeletedIds(prev => ({ ...prev, [id]: nextLogicalTime() }));
      setPlans(prev => prev.filter(p => p.id !== id));
  };

  const handleSkipPlan = (planId: string) => {
    const plan = plans.find(p => p.id === planId);
    if (!plan || (plan.maxOccurrences && plan.occurrencesGenerated >= plan.maxOccurrences)) return;
    const dueDate = addTime(plan.startDate, plan.frequency, plan.occurrencesGenerated); dueDate.setHours(0,0,0,0);
    executePlanApplication(planId, dueDate, true, undefined, true);
  };

  const handleConfirmShiftCycle = () => { if (shiftCycleDialog) { shiftCycleTo(shiftCycleDialog.newDate); setViewDate(shiftCycleDialog.newDate); executePlanApplication(shiftCycleDialog.planId, shiftCycleDialog.newDate, shiftCycleDialog.isPaid, shiftCycleDialog.actualAmount); setShiftCycleDialog(null); } };
  const handleAlternativeKeepCycle = () => { if (shiftCycleDialog) { executePlanApplication(shiftCycleDialog.planId, shiftCycleDialog.newDate, shiftCycleDialog.isPaid, shiftCycleDialog.actualAmount); setShiftCycleDialog(null); } };

  // Translations helper
  const t = translations[language];

  return (
    <div className="min-h-screen pb-20 bg-gray-50 dark:bg-black text-gray-900 dark:text-gray-300 font-sans transition-colors relative">
      <SummaryBar snapshot={snapshot} onUpdateDate={handleUpdateBillingDate} onSwipeCycle={handleSwipeCycle} syncStatus={syncStatus} language={language} />

      <main className="max-w-4xl mx-auto px-4">
        <FilterBar
            filterText={filterText} onFilterChange={setFilterText}
            sortOption={sortOption} onSortChange={setSortOption}
            onOpenDateFilter={() => setIsDateFilterOpen(true)}
            hasDateFilter={!!(filterStartDate || filterEndDate)}
            language={language}
        />

        {plans.length > 0 && (
            <div className="mb-4">
                <div className="flex items-center gap-2 mb-1 cursor-pointer group select-none" onClick={() => setShowPlanned(!showPlanned)}>
                    <svg className="w-2.5 h-2.5 text-gray-500 dark:text-gray-600 transition-transform duration-200" style={{ transform: showPlanned ? 'rotate(90deg)' : 'rotate(0deg)' }} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M9 5l7 7-7 7" /></svg>
                    <h3 className="text-xs font-bold text-gray-500 uppercase tracking-widest group-hover:text-gray-800 dark:group-hover:text-gray-300 transition-colors">{t.planned}</h3>
                </div>
                {showPlanned && <PlanList
                    plans={plans}
                    onEdit={(p) => { setEditingItem(p); setIsModalOpen(true); }}
                    onApplyNow={handleApplyPlanNow}
                    onSpend={setPendingSpendPlanId}
                    spentById={planSpentById}
                    currentPeriodEnd={snapshot.periodEnd}
                    filterText={filterText}
                    sortOption={sortOption}
                    designConfig={designConfig}
                    categories={categoryDefs}
                    startDate={filterStartDate}
                    endDate={filterEndDate}
                    language={language}
                />}
            </div>
        )}

        <div className="mb-6">
            <div className="flex items-center gap-2 mb-1 mt-4 cursor-pointer group select-none" onClick={() => setShowHistory(!showHistory)}>
                 <svg className="w-2.5 h-2.5 text-gray-500 dark:text-gray-600 transition-transform duration-200" style={{ transform: showHistory ? 'rotate(90deg)' : 'rotate(0deg)' }} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M9 5l7 7-7 7" /></svg>
                 <h1 className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest group-hover:text-gray-800 dark:group-hover:text-gray-200 transition-colors">{t.history}</h1>
            </div>
            {showHistory && <TransactionGrid
                transactions={transactions}
                onDelete={deleteTransaction}
                onEdit={(t) => { setEditingItem(t); setIsModalOpen(true); }}
                onAddEntry={() => { setEditingItem(null); setIsModalOpen(true); }}
                filterText={filterText}
                sortOption={sortOption}
                designConfig={designConfig}
                categories={categoryDefs}
                startDate={filterStartDate}
                endDate={filterEndDate}
                language={language}
                today={today}
            />}
        </div>
      </main>

      <div className="fixed bottom-1 w-full flex justify-center pointer-events-none select-none z-0">
          <span className="text-[10px] font-mono font-bold text-gray-500 dark:text-gray-500 opacity-40">v{APP_VERSION}</span>
      </div>

      <button
          onClick={() => setIsSettingsOpen(true)}
          className="fixed bottom-6 left-6 w-10 h-10 bg-gray-200 dark:bg-gray-800 hover:bg-gray-300 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 rounded-full shadow-lg flex items-center justify-center transition-transform hover:scale-105 active:scale-95 z-40 border border-gray-300 dark:border-gray-700"
          title={t.settings}
      >
          <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
      </button>

      {syncStatus !== 'offline' && (
        <div className="fixed bottom-2 left-6 z-50 flex items-center gap-1.5">
             <div className={`w-1.5 h-1.5 rounded-full ${syncStatus === 'synced' ? 'bg-emerald-500 shadow-[0_0_5px_rgba(16,185,129,0.5)]' : syncStatus === 'syncing' ? 'bg-indigo-500 animate-pulse' : 'bg-rose-500'}`}></div>
             <span className="text-[9px] text-gray-400 dark:text-gray-600 font-bold tracking-wider">
                {syncStatus === 'synced'
                    ? (syncStats ? `SYNCED (↑${(syncStats.up/1024).toFixed(1)}KB ↓${(syncStats.down/1024).toFixed(1)}KB)` : 'SYNCED')
                    : syncStatus === 'syncing' ? 'SYNCING...' : 'ERROR'}
             </span>
        </div>
      )}

      <button
          onClick={() => setIsModalOpen(true)}
          className="fixed bottom-6 right-6 w-14 h-14 bg-indigo-600 hover:bg-indigo-500 text-white rounded-full shadow-2xl flex items-center justify-center text-3xl font-light transition-transform hover:scale-105 active:scale-95 z-40 border border-indigo-400/30"
          title={t.addTransaction}
      >
          +
      </button>

      {showDesignDebug && (
          <DesignDebugger config={designConfig} onChange={setDesignConfig} onClose={() => setShowDesignDebug(false)} />
      )}
      <AddTransactionModal
        isOpen={isModalOpen} onClose={() => { setIsModalOpen(false); setEditingItem(null); }} onSave={handleSaveData} initialData={editingItem} categories={categoryDefs} language={language}
        onSkipPlan={handleSkipPlan} onDeletePlan={deletePlan}
      />
      <CalculatorSheet
        isOpen={!!pendingActualAmount}
        initialValue={(() => {
          const plan = plans.find(p => p.id === pendingActualAmount?.planId);
          if (!plan) return '';
          const spent = planSpentById[plan.id];
          return String(spent ? getPlanRemaining(plan, spent).amount : plan.amount);
        })()}
        onClose={() => setPendingActualAmount(null)}
        onApply={handleActualAmount}
        calculatorLabel={t.actualAmount}
      />
      <CalculatorSheet
        isOpen={!!pendingSpendPlanId}
        initialValue=""
        onClose={() => setPendingSpendPlanId(null)}
        onApply={handleSpendAmount}
        calculatorLabel={`${t.spend} · ${plans.find(p => p.id === pendingSpendPlanId)?.description ?? ''}`}
      />
      <SettingsModal
        isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} isDarkMode={isDarkMode} onToggleTheme={() => setIsDarkMode(!isDarkMode)}
        syncConfig={syncConfig} onSaveSyncConfig={handleSaveSyncConfig} onClearData={handleClearDataRequest} onExportData={handleExportData} onImportData={handleImportData} onAddMockData={handleAddMockData}
        showDesignDebug={showDesignDebug} onToggleDesignDebug={() => setShowDesignDebug(!showDesignDebug)}
        onOpenCategoryManager={() => setIsCategoryManagerOpen(true)}
        language={language} onLanguageChange={setLanguage}
      />
      <CategoryManager
        isOpen={isCategoryManagerOpen}
        onClose={() => setIsCategoryManagerOpen(false)}
        categories={categoryDefs}
        onSave={(nextCategories) => {
            const previous = stateRef.current.categoryDefs;
            const previousById = new Map(previous.map(category => [category.id, category]));
            const timestampedCategories = nextCategories.map(category => {
                const old = previousById.get(category.id);
                return !old || old.name !== category.name || old.color !== category.color
                    ? { ...category, lastModified: nextLogicalTime() }
                    : { ...category, lastModified: old.lastModified };
            });
            const nextIds = new Set(nextCategories.map(category => category.id));
            const removed = previous.filter(category => !nextIds.has(category.id));
            const names = { ...stateRef.current.deletedCategoryNames };
            const ids = { ...stateRef.current.deletedCategoryIds };
            const now = nextLogicalTime();
            removed.forEach(category => { names[category.id] = category.name; ids[category.id] = now; });
            nextCategories.forEach(category => {
                Object.entries(names).forEach(([id, name]) => {
                    if (name.toLowerCase() === category.name.toLowerCase()) { delete names[id]; delete ids[id]; }
                });
            });
            setDeletedCategoryNames(names);
            setDeletedCategoryIds(ids);
            setCategoryDefs(timestampedCategories);
        }}
        language={language}
      />
      <DateRangeModal
        isOpen={isDateFilterOpen}
        startDate={filterStartDate}
        endDate={filterEndDate}
        onClose={() => setIsDateFilterOpen(false)}
        onApply={(start, end) => {
            setFilterStartDate(start);
            setFilterEndDate(end);
        }}
        language={language}
      />

      <ConfirmModal
        isOpen={!!shiftCycleDialog} title={t.confirmTitle} message={`This payment (${shiftCycleDialog?.newDate.toLocaleDateString()}) falls in the next billing cycle. Start a shifted cycle on ${shiftCycleDialog?.newDate.toLocaleDateString()}? Regular cycles resume after it ends.`}
        onConfirm={handleConfirmShiftCycle} confirmText="Yes, Shift Cycle" onAlternative={handleAlternativeKeepCycle} alternativeText="No, Keep Current" onCancel={() => setShiftCycleDialog(null)} cancelText={t.cancel}
      />
      <ConfirmModal
        isOpen={isClearDataConfirmOpen}
        title={t.clearData}
        message={clearDataError || (syncConfig.enabled
          ? 'This will clear transactions, plans, categories, and billing metadata from this sync account and this device. Cloud deletion must finish before local data is cleared.'
          : 'This will delete all local transactions, plans, categories, and reset billing metadata. This cannot be undone.')}
        onConfirm={performClearData}
        onCancel={() => { setIsClearDataConfirmOpen(false); clearDataSyncBlockedRef.current = false; setClearDataError(''); }}
        confirmText={isClearingData ? 'Clearing…' : t.yes}
        confirmDisabled={isClearingData}
        cancelText={t.cancel}
      />
      {transitionState && (
          <PeriodTransitionModal
            isOpen={transitionState.isOpen} targetDate={transitionState.targetDate} pendingPlans={transitionState.pendingItems}
            onResolve={handleResolveTransitionItem} onContinue={handleFinishTransition} onCancel={() => setTransitionState(null)}
            language={language}
          />
      )}
    </div>
  );
}
