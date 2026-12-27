'use client';

/**
 * @file app/admin/rider-ledger/RiderLedgerClient.tsx
 * @description Elevated-administrator financial ledger console for Bajaur OX Shoes (F-05 Phase 2C-D).
 * Exclusively consumes elevated-admin Server Actions from `actions/rider-ledger.actions.ts`.
 * Never mutates balances directly and never supplies actor identity from the client.
 * Strict TypeScript: ZERO `any`.
 */

import { useState, useCallback, useEffect } from 'react';
import Link from 'next/link';
import { Logo } from '@/components/layout/Logo';
import {
  adjustRiderWalletAction,
  getRiderLedgerStatementAction,
  getRidersForLedgerAction,
  reconcileRiderLedgerAction,
  reverseRiderLedgerEntryAction,
  settleRiderCodAction,
  type LedgerRiderSummary,
  type RiderLedgerRosterFilter,
  type RidersForLedgerResult,
} from '@/actions/rider-ledger.actions';
import { formatDateTime } from '@/lib/formatters/date';
import {
  RiderLedgerBucket,
  RiderLedgerEntryType,
  type IRiderLedgerEntry,
  type ReconcileRiderLedgerResult,
  type RiderLedgerBucketReconciliation,
} from '@/types';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';

interface RiderLedgerClientProps {
  initialData: RidersForLedgerResult;
  initialLoadError: string | null;
  adminRoleLabel: 'Super Admin' | 'Admin';
}

const STATEMENT_PAGE_SIZE = 50;
const MIN_NOTE_LEN = 5;
const MAX_NOTE_LEN = 500;
const POSITIVE_PKR_REGEX = /^\d+(?:\.\d{1,2})?$/;

function createIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}:${crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Formats PKR amounts without rounding away valid 1–2 decimal paisa precision.
 */
function formatLedgerPKR(amount: number): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return 'PKR —';
  }
  const normalized = amount === 0 ? 0 : amount;
  const formatted = normalized.toLocaleString('en-PK', {
    minimumFractionDigits: Number.isInteger(normalized) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `PKR ${formatted}`;
}

function validatePositivePkrInput(raw: string, label: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} is required.` };
  }
  if (!POSITIVE_PKR_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `${label} must be a positive PKR amount with at most two decimal places.`,
    };
  }
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return { ok: false, error: `${label} must be greater than zero.` };
  }
  return { ok: true, value: trimmed };
}

function validateNoteInput(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_NOTE_LEN) {
    return { ok: false, error: `Reason/note must be at least ${MIN_NOTE_LEN} characters.` };
  }
  if (trimmed.length > MAX_NOTE_LEN) {
    return { ok: false, error: `Reason/note cannot exceed ${MAX_NOTE_LEN} characters.` };
  }
  return { ok: true, value: trimmed };
}

function formatEntryType(entryType: RiderLedgerEntryType): string {
  switch (entryType) {
    case RiderLedgerEntryType.OPENING_BALANCE:
      return 'Opening Balance';
    case RiderLedgerEntryType.DELIVERY_COMMISSION:
      return 'Delivery Commission';
    case RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT:
      return 'Admin Credit';
    case RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT:
      return 'Admin Debit';
    case RiderLedgerEntryType.COD_COLLECTED:
      return 'COD Collected';
    case RiderLedgerEntryType.COD_OFFICE_SETTLEMENT:
      return 'COD Settlement';
    case RiderLedgerEntryType.REVERSAL:
      return 'Reversal';
    default:
      return String(entryType);
  }
}

function ReconciliationBucketCard({
  title,
  summary,
}: {
  title: string;
  summary: RiderLedgerBucketReconciliation;
}) {
  const isPass = summary.status === 'PASS';
  const isUninitialized = summary.status === 'UNINITIALIZED';

  const badgeClass = isPass
    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
    : isUninitialized
    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
    : 'bg-red-500/20 text-red-300 border border-red-500/40';

  const requiresManualReview = !isPass;

  return (
    <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-black uppercase tracking-wider text-neutral-200">{title}</span>
        <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-full uppercase ${badgeClass}`}>
          {summary.status}
        </span>
      </div>

      {summary.reason && (
        <div
          className={`p-2.5 rounded-xl text-[11px] font-mono flex items-start gap-2 ${
            isUninitialized
              ? 'bg-amber-950/60 border border-amber-500/30 text-amber-200'
              : 'bg-red-950/60 border border-red-500/30 text-red-200'
          }`}
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-bold">{summary.reason}</div>
            {requiresManualReview && (
              <div className="font-sans text-[10px] opacity-90">
                Manual review required. Reconciliation is read-only and made no changes.
              </div>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
        <span className="text-neutral-500">Live Balance</span>
        <span className="text-right font-mono font-bold text-white">{formatLedgerPKR(summary.liveBalance)}</span>

        <span className="text-neutral-500">Ledger Balance</span>
        <span className="text-right font-mono text-neutral-200">{formatLedgerPKR(summary.ledgerBalance)}</span>

        <span className="text-neutral-500">Opening Balance</span>
        <span className="text-right font-mono text-neutral-300">{formatLedgerPKR(summary.openingBalance)}</span>

        <span className="text-neutral-500">Net Delta Sum</span>
        <span className="text-right font-mono text-neutral-300">{formatLedgerPKR(summary.signedDeltaSum)}</span>

        <span className="text-neutral-500">Drift</span>
        <span
          className={`text-right font-mono font-bold ${
            Math.abs(summary.drift) > 1e-6 ? 'text-red-400' : 'text-emerald-400'
          }`}
        >
          {formatLedgerPKR(summary.drift)}
        </span>

        <span className="text-neutral-500">Entries / Opening</span>
        <span className="text-right font-mono text-neutral-300">
          {summary.entryCount} / {summary.openingEntryCount}
        </span>
      </div>
    </div>
  );
}

export function RiderLedgerClient({
  initialData,
  initialLoadError,
  adminRoleLabel,
}: RiderLedgerClientProps) {
  const [roster, setRoster] = useState<RidersForLedgerResult>(initialData);
  const [rosterFilter, setRosterFilter] = useState<RiderLedgerRosterFilter>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [loadingRoster, setLoadingRoster] = useState(false);

  const [selectedRiderId, setSelectedRiderId] = useState<string | null>(
    initialData.riders[0]?._id ?? null
  );

  const [reconciliation, setReconciliation] = useState<ReconcileRiderLedgerResult | null>(null);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [loadingReconcile, setLoadingReconcile] = useState(false);

  const [statementBucket, setStatementBucket] = useState<'all' | RiderLedgerBucket>('all');
  const [statementOffset, setStatementOffset] = useState(0);
  const [statementEntries, setStatementEntries] = useState<IRiderLedgerEntry[]>([]);
  const [statementError, setStatementError] = useState<string | null>(null);
  const [loadingStatement, setLoadingStatement] = useState(false);

  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(
    initialLoadError ? { type: 'error', text: initialLoadError } : null
  );

  // Modal: COD Settlement
  const [codModalOpen, setCodModalOpen] = useState(false);
  const [codAmount, setCodAmount] = useState('');
  const [codNote, setCodNote] = useState('');
  const [codIdempotencyKey, setCodIdempotencyKey] = useState('');
  const [codConfirmed, setCodConfirmed] = useState(false);
  const [codError, setCodError] = useState<string | null>(null);
  const [codSubmitting, setCodSubmitting] = useState(false);

  // Modal: Wallet Adjustment
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletDirection, setWalletDirection] = useState<'credit' | 'debit'>('credit');
  const [walletAmount, setWalletAmount] = useState('');
  const [walletNote, setWalletNote] = useState('');
  const [walletIdempotencyKey, setWalletIdempotencyKey] = useState('');
  const [walletConfirmed, setWalletConfirmed] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [walletSubmitting, setWalletSubmitting] = useState(false);

  // Modal: Reversal
  const [reversalTarget, setReversalTarget] = useState<IRiderLedgerEntry | null>(null);
  const [reversalNote, setReversalNote] = useState('');
  const [reversalIdempotencyKey, setReversalIdempotencyKey] = useState('');
  const [reversalConfirmed, setReversalConfirmed] = useState(false);
  const [reversalError, setReversalError] = useState<string | null>(null);
  const [reversalSubmitting, setReversalSubmitting] = useState(false);

  const selectedRider: LedgerRiderSummary | null =
    roster.riders.find((r) => r._id === selectedRiderId) ?? null;

  const loadRoster = useCallback(
    async (filterValue: RiderLedgerRosterFilter, searchValue: string) => {
      setLoadingRoster(true);
      try {
        const res = await getRidersForLedgerAction({
          filter: filterValue,
          search: searchValue.trim() || undefined,
        });
        if (res.success && res.data) {
          setRoster(res.data);
          setSelectedRiderId((prev) => {
            if (prev && res.data.riders.some((r) => r._id === prev)) return prev;
            return res.data.riders[0]?._id ?? null;
          });
        } else {
          setNotice({ type: 'error', text: res.success ? 'Failed to load riders.' : res.error });
        }
      } finally {
        setLoadingRoster(false);
      }
    },
    []
  );

  const loadReconciliation = useCallback(async (partnerId: string) => {
    setLoadingReconcile(true);
    setReconcileError(null);
    try {
      const res = await reconcileRiderLedgerAction(partnerId);
      if (res.success && res.data) {
        setReconciliation(res.data);
      } else {
        setReconciliation(null);
        setReconcileError(res.success ? 'Reconciliation failed.' : res.error);
      }
    } finally {
      setLoadingReconcile(false);
    }
  }, []);

  const loadStatement = useCallback(
    async (partnerId: string, bucket: 'all' | RiderLedgerBucket, offset: number) => {
      setLoadingStatement(true);
      setStatementError(null);
      try {
        const res = await getRiderLedgerStatementAction({
          partnerId,
          bucket: bucket === 'all' ? undefined : bucket,
          limit: STATEMENT_PAGE_SIZE,
          offset,
        });
        if (res.success && res.data) {
          setStatementEntries(res.data);
        } else {
          setStatementEntries([]);
          setStatementError(res.success ? 'Failed to load statement.' : res.error);
        }
      } finally {
        setLoadingStatement(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!selectedRiderId) {
      setReconciliation(null);
      setStatementEntries([]);
      return;
    }
    void loadReconciliation(selectedRiderId);
    void loadStatement(selectedRiderId, statementBucket, statementOffset);
  }, [selectedRiderId, statementBucket, statementOffset, loadReconciliation, loadStatement]);

  const handleSelectRider = (riderId: string) => {
    if (riderId === selectedRiderId) return;
    setSelectedRiderId(riderId);
    setStatementOffset(0);
    setReconciliation(null);
    setReconcileError(null);
    setStatementEntries([]);
    setStatementError(null);
  };

  const handleFilterChange = (nextFilter: RiderLedgerRosterFilter) => {
    setRosterFilter(nextFilter);
    void loadRoster(nextFilter, searchTerm);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadRoster(rosterFilter, searchTerm);
  };

  const refreshSelectedRiderData = async (partnerId: string) => {
    await Promise.all([
      loadRoster(rosterFilter, searchTerm),
      loadReconciliation(partnerId),
      loadStatement(partnerId, statementBucket, statementOffset),
    ]);
  };

  // --- COD Settlement Modal Handlers ---
  const openCodModal = () => {
    if (!selectedRider) return;
    setCodAmount('');
    setCodNote('');
    setCodIdempotencyKey(createIdempotencyKey(`cod-settle:${selectedRider._id}`));
    setCodConfirmed(false);
    setCodError(null);
    setCodModalOpen(true);
  };

  const handleCodSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRider) return;
    setCodError(null);

    const amountCheck = validatePositivePkrInput(codAmount, 'Settlement amount');
    if (!amountCheck.ok) {
      setCodError(amountCheck.error);
      return;
    }
    const noteCheck = validateNoteInput(codNote);
    if (!noteCheck.ok) {
      setCodError(noteCheck.error);
      return;
    }
    if (!codConfirmed) {
      setCodError('Please confirm the COD settlement details before submitting.');
      return;
    }

    setCodSubmitting(true);
    try {
      const res = await settleRiderCodAction({
        partnerId: selectedRider._id,
        amountReceived: amountCheck.value,
        idempotencyKey: codIdempotencyKey,
        note: noteCheck.value,
      });

      if (res.success && res.data) {
        const replaySuffix = res.data.idempotentReplay ? ' (idempotent replay — no duplicate entry created)' : '';
        setNotice({
          type: 'success',
          text: `COD settlement of ${formatLedgerPKR(res.data.entry.amount)} recorded for ${selectedRider.name}. Remaining COD: ${formatLedgerPKR(res.data.balanceAfter)}${replaySuffix}.`,
        });
        setCodModalOpen(false);
        await refreshSelectedRiderData(selectedRider._id);
      } else {
        setCodError(res.success ? 'COD settlement failed.' : res.error);
      }
    } finally {
      setCodSubmitting(false);
    }
  };

  // --- Wallet Adjustment Modal Handlers ---
  const openWalletModal = () => {
    if (!selectedRider || selectedRider.isDeleted) return;
    setWalletDirection('credit');
    setWalletAmount('');
    setWalletNote('');
    setWalletIdempotencyKey(createIdempotencyKey(`wallet-adj:${selectedRider._id}`));
    setWalletConfirmed(false);
    setWalletError(null);
    setWalletModalOpen(true);
  };

  const handleWalletSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRider) return;
    setWalletError(null);

    if (selectedRider.isDeleted) {
      setWalletError('Wallet adjustments are blocked for soft-deleted delivery partners.');
      return;
    }
    const amountCheck = validatePositivePkrInput(walletAmount, 'Wallet adjustment amount');
    if (!amountCheck.ok) {
      setWalletError(amountCheck.error);
      return;
    }
    const noteCheck = validateNoteInput(walletNote);
    if (!noteCheck.ok) {
      setWalletError(noteCheck.error);
      return;
    }
    if (!walletConfirmed) {
      setWalletError('Please confirm the wallet adjustment details before submitting.');
      return;
    }

    setWalletSubmitting(true);
    try {
      const res = await adjustRiderWalletAction({
        partnerId: selectedRider._id,
        direction: walletDirection,
        amount: amountCheck.value,
        idempotencyKey: walletIdempotencyKey,
        note: noteCheck.value,
      });

      if (res.success && res.data) {
        const replaySuffix = res.data.idempotentReplay ? ' (idempotent replay — no duplicate entry created)' : '';
        setNotice({
          type: 'success',
          text: `Wallet ${walletDirection} of ${formatLedgerPKR(res.data.entry.amount)} recorded for ${selectedRider.name}. New balance: ${formatLedgerPKR(res.data.balanceAfter)}${replaySuffix}.`,
        });
        setWalletModalOpen(false);
        await refreshSelectedRiderData(selectedRider._id);
      } else {
        setWalletError(res.success ? 'Wallet adjustment failed.' : res.error);
      }
    } finally {
      setWalletSubmitting(false);
    }
  };

  // --- Reversal Modal Handlers ---
  const openReversalModal = (entry: IRiderLedgerEntry) => {
    if (!selectedRider) return;
    setReversalTarget(entry);
    setReversalNote('');
    setReversalIdempotencyKey(createIdempotencyKey(`reversal:${String(entry._id)}`));
    setReversalConfirmed(false);
    setReversalError(null);
  };

  const handleReversalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRider || !reversalTarget) return;
    setReversalError(null);

    const noteCheck = validateNoteInput(reversalNote);
    if (!noteCheck.ok) {
      setReversalError(noteCheck.error);
      return;
    }
    if (!reversalConfirmed) {
      setReversalError('Please confirm this full compensating reversal before submitting.');
      return;
    }

    setReversalSubmitting(true);
    try {
      const res = await reverseRiderLedgerEntryAction({
        expectedPartnerId: selectedRider._id,
        originalEntryId: String(reversalTarget._id),
        idempotencyKey: reversalIdempotencyKey,
        note: noteCheck.value,
      });

      if (res.success && res.data) {
        const replaySuffix = res.data.idempotentReplay ? ' (idempotent replay)' : '';
        setNotice({
          type: 'success',
          text: `Full reversal of ${formatLedgerPKR(res.data.entry.amount)} (${res.data.entry.bucket.toUpperCase()}) recorded for ${selectedRider.name}. New balance: ${formatLedgerPKR(res.data.balanceAfter)}${replaySuffix}.`,
        });
        setReversalTarget(null);
        await refreshSelectedRiderData(selectedRider._id);
      } else {
        setReversalError(res.success ? 'Reversal failed.' : res.error);
      }
    } finally {
      setReversalSubmitting(false);
    }
  };

  const reversedEntryIdsOnPage = new Set(
    statementEntries
      .filter((e) => e.entryType === RiderLedgerEntryType.REVERSAL && e.reversesEntryId)
      .map((e) => String(e.reversesEntryId))
  );

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 flex flex-col selection:bg-amber-500 selection:text-black">
      {/* Header */}
      <header className="border-b border-neutral-800 bg-neutral-900/90 backdrop-blur-md px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 sticky top-0 z-30">
        <div className="flex items-center gap-3">
          <Logo theme="dark" size="sm" withLink={false} />
          <span className="text-[10px] font-black px-2.5 py-0.5 rounded bg-amber-400 text-black uppercase tracking-widest font-mono whitespace-nowrap inline-flex items-center gap-1">
            <ShieldCheck className="h-3 w-3" />
            Rider Ledger ({adminRoleLabel})
          </span>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <Link
            href="/admin/delivery-partners"
            className="px-3 py-1.5 rounded-full bg-neutral-800 hover:bg-neutral-700 text-neutral-200 transition-colors"
          >
            Fleet Directory
          </Link>
          <Link
            href="/admin"
            className="text-neutral-400 hover:text-white transition-colors inline-flex items-center gap-1"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Main ERP</span>
          </Link>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 w-full flex-1 space-y-6">
        {/* Title & Summary Metrics */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-black uppercase tracking-tight text-white flex items-center gap-2.5">
              <Scale className="h-6 w-6 text-amber-400" />
              <span>F-05 Rider Financial Ledger</span>
            </h1>
            <p className="text-xs text-neutral-400">
              Elevated-administrator console for partial COD settlements, wallet adjustments, full reversals, and read-only reconciliation.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadRoster(rosterFilter, searchTerm);
              if (selectedRiderId) {
                void loadReconciliation(selectedRiderId);
                void loadStatement(selectedRiderId, statementBucket, statementOffset);
              }
            }}
            disabled={loadingRoster || loadingReconcile || loadingStatement}
            className="px-4 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-xs font-bold inline-flex items-center gap-2 self-start md:self-auto disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                loadingRoster || loadingReconcile || loadingStatement ? 'animate-spin text-amber-400' : ''
              }`}
            />
            <span>Refresh</span>
          </button>
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <span className="text-[11px] text-neutral-400">Total Outstanding COD</span>
            <div className="text-xl font-black font-mono text-amber-400">
              {formatLedgerPKR(roster.totalOutstandingCod)}
            </div>
            <span className="text-[10px] text-neutral-500">All riders (active + soft-deleted)</span>
          </div>
          <div className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <span className="text-[11px] text-neutral-400">Soft-Deleted COD Due</span>
            <div
              className={`text-xl font-black font-mono ${
                roster.softDeletedOutstandingCod > 0 ? 'text-red-400' : 'text-neutral-300'
              }`}
            >
              {formatLedgerPKR(roster.softDeletedOutstandingCod)}
            </div>
            <span className="text-[10px] text-neutral-500">{roster.softDeletedCount} deactivated rider(s)</span>
          </div>
          <div className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <span className="text-[11px] text-neutral-400">Active Riders</span>
            <div className="text-xl font-black font-mono text-emerald-400">{roster.activeCount}</div>
            <span className="text-[10px] text-neutral-500">Wallet adjustments permitted</span>
          </div>
          <div className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <span className="text-[11px] text-neutral-400">Total Riders</span>
            <div className="text-xl font-black font-mono text-white">{roster.totalCount}</div>
            <span className="text-[10px] text-neutral-500">Historical records preserved</span>
          </div>
        </div>

        {/* Global Status Notice */}
        {notice && (
          <div
            role="status"
            className={`p-3.5 rounded-2xl text-xs font-medium flex items-center justify-between gap-3 ${
              notice.type === 'success'
                ? 'bg-emerald-950/70 border border-emerald-500/40 text-emerald-200'
                : 'bg-red-950/70 border border-red-500/40 text-red-200'
            }`}
          >
            <div className="flex items-center gap-2">
              {notice.type === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
              )}
              <span>{notice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-neutral-400 hover:text-white"
              aria-label="Dismiss message"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Main Workspace Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Rider Roster */}
          <section className="lg:col-span-4 bg-neutral-900 border border-neutral-800 rounded-3xl p-4 space-y-4">
            <div className="space-y-3">
              <div className="flex flex-wrap gap-1.5 text-[11px] font-bold">
                {(
                  [
                    { key: 'all', label: 'All' },
                    { key: 'active', label: 'Active' },
                    { key: 'soft_deleted', label: 'Soft-Deleted' },
                    { key: 'outstanding_cod', label: 'Outstanding COD' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleFilterChange(item.key)}
                    className={`px-2.5 py-1 rounded-lg transition-colors ${
                      rosterFilter === item.key
                        ? 'bg-amber-400 text-black'
                        : 'bg-neutral-950 text-neutral-300 border border-neutral-800 hover:border-neutral-700'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleSearchSubmit} className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="h-3.5 w-3.5 text-neutral-500 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Search name, phone, city..."
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl pl-8 pr-3 py-2 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400"
                  />
                </div>
                <button
                  type="submit"
                  className="px-3 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-xs font-bold text-neutral-200"
                >
                  Find
                </button>
              </form>
            </div>

            <div className="space-y-2 max-h-[600px] overflow-y-auto pr-1">
              {loadingRoster ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-neutral-400">
                  <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                  <span>Loading riders...</span>
                </div>
              ) : roster.riders.length === 0 ? (
                <div className="py-10 text-center text-xs text-neutral-500">
                  No riders match the current filter.
                </div>
              ) : (
                roster.riders.map((rider) => {
                  const selected = rider._id === selectedRiderId;
                  return (
                    <button
                      key={rider._id}
                      type="button"
                      onClick={() => handleSelectRider(rider._id)}
                      className={`w-full text-left p-3.5 rounded-2xl border transition-all space-y-2 ${
                        selected
                          ? 'bg-neutral-800/80 border-amber-400/60 shadow-sm'
                          : 'bg-neutral-950/70 border-neutral-800 hover:border-neutral-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-xs text-white truncate">{rider.name}</div>
                          <div className="text-[11px] font-mono text-neutral-400">
                            {rider.phone} · {rider.city}
                          </div>
                        </div>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${
                            rider.isDeleted
                              ? 'bg-red-500/20 text-red-300 border border-red-500/30'
                              : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                          }`}
                        >
                          {rider.isDeleted ? 'Soft-Deleted' : 'Active'}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-[11px] pt-1 border-t border-neutral-800/80">
                        <div>
                          <span className="text-neutral-500 block">Wallet</span>
                          <span className="font-mono font-bold text-emerald-400">
                            {formatLedgerPKR(rider.walletBalance)}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="text-neutral-500 block">COD Due</span>
                          <span
                            className={`font-mono font-bold ${
                              rider.codCollectedBalance > 0 ? 'text-amber-400' : 'text-neutral-400'
                            }`}
                          >
                            {formatLedgerPKR(rider.codCollectedBalance)}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {/* Right: Selected Rider Workspace */}
          <section className="lg:col-span-8 space-y-6">
            {!selectedRider ? (
              <div className="bg-neutral-900 border border-neutral-800 rounded-3xl p-12 text-center text-sm text-neutral-400">
                Select a delivery partner on the left to inspect balances, run reconciliation, and manage ledger entries.
              </div>
            ) : (
              <>
                {/* Selected Rider Header & Action Controls */}
                <div className="bg-neutral-900 border border-neutral-800 rounded-3xl p-5 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-lg font-black text-white">{selectedRider.name}</h2>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase ${
                            selectedRider.isDeleted
                              ? 'bg-red-500/20 text-red-300 border border-red-500/30'
                              : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                          }`}
                        >
                          {selectedRider.isDeleted ? 'Soft-Deleted' : selectedRider.status}
                        </span>
                      </div>
                      <p className="text-xs font-mono text-neutral-400">
                        ID: {selectedRider._id} · {selectedRider.phone} · {selectedRider.city} · Deliveries: {selectedRider.totalDeliveries}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={openCodModal}
                        className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-black text-xs font-black uppercase tracking-wider"
                      >
                        Settle COD
                      </button>
                      <button
                        type="button"
                        onClick={openWalletModal}
                        disabled={selectedRider.isDeleted}
                        title={
                          selectedRider.isDeleted
                            ? 'Wallet adjustments are blocked for soft-deleted riders.'
                            : 'Create wallet credit or debit adjustment'
                        }
                        className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-black uppercase tracking-wider inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Wallet className="h-3.5 w-3.5" />
                        <span>Adjust Wallet</span>
                      </button>
                    </div>
                  </div>

                  {selectedRider.isDeleted && (
                    <div className="p-3 rounded-xl bg-amber-950/50 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                      <span>
                        Soft-deleted rider: COD settlement, reconciliation, ledger statements, and verified reversals remain available. Wallet adjustments are blocked and the account will not be restored.
                      </span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div className="p-3.5 rounded-2xl bg-neutral-950 border border-neutral-800 flex items-center justify-between">
                      <span className="text-xs text-neutral-400">Wallet Balance</span>
                      <span className="text-lg font-black font-mono text-emerald-400">
                        {formatLedgerPKR(selectedRider.walletBalance)}
                      </span>
                    </div>
                    <div className="p-3.5 rounded-2xl bg-neutral-950 border border-neutral-800 flex items-center justify-between">
                      <span className="text-xs text-neutral-400">COD Outstanding</span>
                      <span className="text-lg font-black font-mono text-amber-400">
                        {formatLedgerPKR(selectedRider.codCollectedBalance)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Read-Only Reconciliation Panel */}
                <div className="bg-neutral-900 border border-neutral-800 rounded-3xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-black uppercase tracking-wider text-white flex items-center gap-2">
                        <Scale className="h-4 w-4 text-amber-400" />
                        <span>Read-Only Reconciliation</span>
                      </h3>
                      <p className="text-[11px] text-neutral-500">
                        Inspects live balances against the append-only ledger without modifying records.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadReconciliation(selectedRider._id)}
                      disabled={loadingReconcile}
                      className="px-3.5 py-1.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingReconcile ? 'animate-spin' : ''}`} />
                      <span>Re-check</span>
                    </button>
                  </div>

                  {loadingReconcile ? (
                    <div className="py-6 flex items-center justify-center gap-2 text-xs text-neutral-400">
                      <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                      <span>Running read-only reconciliation...</span>
                    </div>
                  ) : reconcileError ? (
                    <div className="p-3 rounded-xl bg-red-950/60 border border-red-500/30 text-red-200 text-xs flex items-center gap-2">
                      <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                      <span>{reconcileError}</span>
                    </div>
                  ) : reconciliation ? (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <ReconciliationBucketCard title="Wallet Bucket" summary={reconciliation.wallet} />
                      <ReconciliationBucketCard title="COD Bucket" summary={reconciliation.cod} />
                    </div>
                  ) : null}
                </div>

                {/* Paginated Ledger Statement */}
                <div className="bg-neutral-900 border border-neutral-800 rounded-3xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-black uppercase tracking-wider text-white">
                        Ledger Statement (Offset Page Size: {STATEMENT_PAGE_SIZE})
                      </h3>
                      <p className="text-[11px] text-neutral-500">
                        Immutable append-only history sorted newest first. Reversals reference the original entry.
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs font-bold">
                      {(['all', RiderLedgerBucket.WALLET, RiderLedgerBucket.COD] as const).map((b) => (
                        <button
                          key={b}
                          type="button"
                          onClick={() => {
                            setStatementBucket(b);
                            setStatementOffset(0);
                          }}
                          className={`px-3 py-1 rounded-lg uppercase text-[11px] transition-colors ${
                            statementBucket === b
                              ? 'bg-amber-400 text-black'
                              : 'bg-neutral-950 text-neutral-300 border border-neutral-800 hover:border-neutral-700'
                          }`}
                        >
                          {b}
                        </button>
                      ))}
                    </div>
                  </div>

                  {loadingStatement ? (
                    <div className="py-10 flex items-center justify-center gap-2 text-xs text-neutral-400">
                      <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                      <span>Loading ledger entries...</span>
                    </div>
                  ) : statementError ? (
                    <div className="p-3 rounded-xl bg-red-950/60 border border-red-500/30 text-red-200 text-xs flex items-center gap-2">
                      <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                      <span>{statementError}</span>
                    </div>
                  ) : statementEntries.length === 0 ? (
                    <div className="py-10 text-center text-xs text-neutral-500">
                      No ledger entries found for this filter.
                    </div>
                  ) : (
                    <div className="overflow-x-auto rounded-2xl border border-neutral-800">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-neutral-950 text-neutral-400 font-mono text-[10px] uppercase border-b border-neutral-800">
                          <tr>
                            <th className="p-3">Date</th>
                            <th className="p-3">Type / Bucket</th>
                            <th className="p-3">Direction & Amount</th>
                            <th className="p-3">Before → After</th>
                            <th className="p-3">Actor & Note</th>
                            <th className="p-3 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-800/80">
                          {statementEntries.map((entry) => {
                            const entryId = String(entry._id);
                            const isOpening = entry.entryType === RiderLedgerEntryType.OPENING_BALANCE;
                            const isReversal = entry.entryType === RiderLedgerEntryType.REVERSAL;
                            const alreadyReversedOnPage = reversedEntryIdsOnPage.has(entryId);
                            const canReverse = !isOpening && !isReversal && !alreadyReversedOnPage;

                            return (
                              <tr key={entryId} className="hover:bg-neutral-800/30 align-top">
                                <td className="p-3 font-mono text-[11px] text-neutral-400 whitespace-nowrap">
                                  <div>{formatDateTime(entry.createdAt)}</div>
                                  <div className="text-[10px] text-neutral-600">{entryId.slice(-8)}</div>
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  <div className="font-bold text-white">{formatEntryType(entry.entryType)}</div>
                                  <span className="text-[10px] font-mono uppercase text-neutral-400">
                                    {entry.bucket}
                                  </span>
                                  {entry.orderNumber && (
                                    <div className="text-[10px] font-mono text-amber-400">#{entry.orderNumber}</div>
                                  )}
                                  {isReversal && entry.reversesEntryId && (
                                    <div className="text-[10px] font-mono text-sky-400">
                                      Reverses {String(entry.reversesEntryId).slice(-8)}
                                    </div>
                                  )}
                                  {alreadyReversedOnPage && (
                                    <div className="text-[10px] font-bold text-amber-400">Reversed</div>
                                  )}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  <div className="font-mono font-bold text-white">
                                    {formatLedgerPKR(entry.amount)}
                                  </div>
                                  <div
                                    className={`text-[10px] font-mono uppercase ${
                                      entry.signedDelta > 0
                                        ? 'text-emerald-400'
                                        : entry.signedDelta < 0
                                        ? 'text-red-400'
                                        : 'text-neutral-400'
                                    }`}
                                  >
                                    {entry.direction} ({entry.signedDelta >= 0 ? '+' : ''}
                                    {entry.signedDelta})
                                  </div>
                                </td>
                                <td className="p-3 font-mono text-[11px] text-neutral-300 whitespace-nowrap">
                                  {formatLedgerPKR(entry.balanceBefore)} → {formatLedgerPKR(entry.balanceAfter)}
                                </td>
                                <td className="p-3 min-w-[200px] max-w-xs space-y-1">
                                  <div className="text-[11px] font-bold text-neutral-200">
                                    {entry.actorName || entry.actorType.toUpperCase()}
                                    <span className="ml-1.5 text-[10px] font-mono font-normal text-neutral-500">
                                      ({entry.actorType})
                                    </span>
                                  </div>
                                  {entry.note && (
                                    <p className="text-[11px] text-neutral-400 break-words">{entry.note}</p>
                                  )}
                                </td>
                                <td className="p-3 text-right whitespace-nowrap">
                                  {canReverse ? (
                                    <button
                                      type="button"
                                      onClick={() => openReversalModal(entry)}
                                      className="px-2.5 py-1 rounded-lg bg-neutral-800 hover:bg-red-900/60 border border-neutral-700 hover:border-red-500/40 text-neutral-200 hover:text-red-200 text-[11px] font-bold inline-flex items-center gap-1"
                                    >
                                      <RotateCcw className="h-3 w-3" />
                                      <span>Reverse</span>
                                    </button>
                                  ) : (
                                    <span className="text-[10px] text-neutral-600">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Pagination Controls */}
                  <div className="flex items-center justify-between text-xs text-neutral-400 pt-1">
                    <span className="font-mono text-[11px]">
                      Offset {statementOffset} · Showing {statementEntries.length} row(s)
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setStatementOffset((prev) => Math.max(0, prev - STATEMENT_PAGE_SIZE))}
                        disabled={statementOffset === 0 || loadingStatement}
                        className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 inline-flex items-center gap-1 disabled:opacity-40"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                        <span>Previous</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setStatementOffset((prev) => prev + STATEMENT_PAGE_SIZE)}
                        disabled={statementEntries.length < STATEMENT_PAGE_SIZE || loadingStatement}
                        className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 inline-flex items-center gap-1 disabled:opacity-40"
                      >
                        <span>Next</span>
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      </main>

      {/* MODAL 1: COD PARTIAL SETTLEMENT */}
      {codModalOpen && selectedRider && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div>
                <h3 className="text-base font-black uppercase text-white">COD Office Settlement</h3>
                <p className="text-[11px] text-neutral-400">
                  {selectedRider.name} · Current COD Due: {formatLedgerPKR(selectedRider.codCollectedBalance)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCodModalOpen(false)}
                disabled={codSubmitting}
                className="text-neutral-400 hover:text-white"
                aria-label="Close COD settlement modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {codError && (
              <div role="alert" className="p-3 rounded-xl bg-red-950/70 border border-red-500/40 text-red-200 text-xs">
                {codError}
              </div>
            )}

            <form onSubmit={handleCodSubmit} className="space-y-4 text-xs">
              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Amount Received (PKR, max 2 decimals) *</label>
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  disabled={codSubmitting}
                  placeholder="e.g. 1500.50"
                  value={codAmount}
                  onChange={(e) => {
                    setCodAmount(e.target.value);
                    setCodConfirmed(false);
                  }}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Settlement Reason / Note (5–500 chars) *</label>
                <textarea
                  required
                  rows={3}
                  disabled={codSubmitting}
                  maxLength={MAX_NOTE_LEN}
                  placeholder="Document cash handover receipt, office reference, or shift details..."
                  value={codNote}
                  onChange={(e) => {
                    setCodNote(e.target.value);
                    setCodConfirmed(false);
                  }}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400"
                />
                <div className="text-[10px] text-neutral-500 text-right font-mono">
                  {codNote.trim().length}/{MAX_NOTE_LEN}
                </div>
              </div>

              <div className="text-[10px] font-mono text-neutral-500 bg-neutral-950 p-2.5 rounded-xl border border-neutral-800 break-all">
                Idempotency Key: {codIdempotencyKey}
              </div>

              <label className="flex items-start gap-2 text-[11px] text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={codConfirmed}
                  onChange={(e) => setCodConfirmed(e.target.checked)}
                  disabled={codSubmitting}
                  className="mt-0.5 accent-amber-400"
                />
                <span>
                  I confirm physical cash of <strong className="font-mono text-amber-400">PKR {codAmount.trim() || '0'}</strong> was received from {selectedRider.name}.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCodModalOpen(false)}
                  disabled={codSubmitting}
                  className="px-4 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={codSubmitting || !codConfirmed}
                  className="px-5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-black uppercase tracking-wider inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {codSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Confirm Settlement</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: WALLET ADJUSTMENT */}
      {walletModalOpen && selectedRider && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div>
                <h3 className="text-base font-black uppercase text-white">Wallet Adjustment</h3>
                <p className="text-[11px] text-neutral-400">
                  {selectedRider.name} · Current Wallet: {formatLedgerPKR(selectedRider.walletBalance)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setWalletModalOpen(false)}
                disabled={walletSubmitting}
                className="text-neutral-400 hover:text-white"
                aria-label="Close wallet adjustment modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {walletError && (
              <div role="alert" className="p-3 rounded-xl bg-red-950/70 border border-red-500/40 text-red-200 text-xs">
                {walletError}
              </div>
            )}

            <form onSubmit={handleWalletSubmit} className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-2">
                {(['credit', 'debit'] as const).map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    disabled={walletSubmitting}
                    onClick={() => {
                      setWalletDirection(dir);
                      setWalletConfirmed(false);
                    }}
                    className={`py-2 rounded-xl font-black uppercase tracking-wider border transition-colors ${
                      walletDirection === dir
                        ? dir === 'credit'
                          ? 'bg-emerald-500 text-black border-emerald-400'
                          : 'bg-red-500 text-white border-red-400'
                        : 'bg-neutral-950 text-neutral-300 border-neutral-800'
                    }`}
                  >
                    {dir}
                  </button>
                ))}
              </div>

              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Amount (PKR, positive, max 2 decimals) *</label>
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  disabled={walletSubmitting}
                  placeholder="e.g. 250.00"
                  value={walletAmount}
                  onChange={(e) => {
                    setWalletAmount(e.target.value);
                    setWalletConfirmed(false);
                  }}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Adjustment Reason / Note (5–500 chars) *</label>
                <textarea
                  required
                  rows={3}
                  disabled={walletSubmitting}
                  maxLength={MAX_NOTE_LEN}
                  placeholder="Explain why this forward wallet credit or debit is being issued..."
                  value={walletNote}
                  onChange={(e) => {
                    setWalletNote(e.target.value);
                    setWalletConfirmed(false);
                  }}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400"
                />
                <div className="text-[10px] text-neutral-500 text-right font-mono">
                  {walletNote.trim().length}/{MAX_NOTE_LEN}
                </div>
              </div>

              <div className="text-[10px] font-mono text-neutral-500 bg-neutral-950 p-2.5 rounded-xl border border-neutral-800 break-all">
                Idempotency Key: {walletIdempotencyKey}
              </div>

              <label className="flex items-start gap-2 text-[11px] text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={walletConfirmed}
                  onChange={(e) => setWalletConfirmed(e.target.checked)}
                  disabled={walletSubmitting}
                  className="mt-0.5 accent-amber-400"
                />
                <span>
                  I confirm a wallet <strong className="uppercase">{walletDirection}</strong> of <strong className="font-mono text-amber-400">PKR {walletAmount.trim() || '0'}</strong> for {selectedRider.name}.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setWalletModalOpen(false)}
                  disabled={walletSubmitting}
                  className="px-4 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={walletSubmitting || !walletConfirmed}
                  className="px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-black uppercase tracking-wider inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {walletSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Confirm Adjustment</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: FULL COMPENSATING REVERSAL */}
      {reversalTarget && selectedRider && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div>
                <h3 className="text-base font-black uppercase text-white">Full Ledger Reversal</h3>
                <p className="text-[11px] text-neutral-400">
                  Target Rider: {selectedRider.name} ({selectedRider._id.slice(-8)})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReversalTarget(null)}
                disabled={reversalSubmitting}
                className="text-neutral-400 hover:text-white"
                aria-label="Close reversal modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="p-3.5 rounded-2xl bg-neutral-950 border border-neutral-800 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-neutral-500">Original Entry ID</span>
                <span className="font-mono text-neutral-200">{String(reversalTarget._id)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Type / Bucket</span>
                <span className="font-bold text-white">
                  {formatEntryType(reversalTarget.entryType)} ({reversalTarget.bucket.toUpperCase()})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Original Direction</span>
                <span className="font-mono uppercase text-neutral-300">{reversalTarget.direction}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Exact Reversal Amount</span>
                <span className="font-mono font-bold text-amber-400">
                  {formatLedgerPKR(reversalTarget.amount)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Original Timestamp</span>
                <span className="font-mono text-[11px] text-neutral-400">
                  {formatDateTime(reversalTarget.createdAt)}
                </span>
              </div>
            </div>

            {reversalError && (
              <div role="alert" className="p-3 rounded-xl bg-red-950/70 border border-red-500/40 text-red-200 text-xs">
                {reversalError}
              </div>
            )}

            <form onSubmit={handleReversalSubmit} className="space-y-4 text-xs">
              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Mandatory Reversal Reason (5–500 chars) *</label>
                <textarea
                  required
                  rows={3}
                  disabled={reversalSubmitting}
                  maxLength={MAX_NOTE_LEN}
                  placeholder="Provide the reason for creating a permanent compensating reversal entry..."
                  value={reversalNote}
                  onChange={(e) => {
                    setReversalNote(e.target.value);
                    setReversalConfirmed(false);
                  }}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400"
                />
                <div className="text-[10px] text-neutral-500 text-right font-mono">
                  {reversalNote.trim().length}/{MAX_NOTE_LEN}
                </div>
              </div>

              <div className="text-[10px] font-mono text-neutral-500 bg-neutral-950 p-2.5 rounded-xl border border-neutral-800 break-all">
                Idempotency Key: {reversalIdempotencyKey}
              </div>

              <label className="flex items-start gap-2 text-[11px] text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={reversalConfirmed}
                  onChange={(e) => setReversalConfirmed(e.target.checked)}
                  disabled={reversalSubmitting}
                  className="mt-0.5 accent-amber-400"
                />
                <span>
                  I confirm this will permanently append a full opposite-direction reversal entry of{' '}
                  <strong className="font-mono text-amber-400">{formatLedgerPKR(reversalTarget.amount)}</strong>{' '}
                  for {selectedRider.name}. The original entry will remain untouched.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setReversalTarget(null)}
                  disabled={reversalSubmitting}
                  className="px-4 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={reversalSubmitting || !reversalConfirmed}
                  className="px-5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black uppercase tracking-wider inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {reversalSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Confirm Reversal</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
