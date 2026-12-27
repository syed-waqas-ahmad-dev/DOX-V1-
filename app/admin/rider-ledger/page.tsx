import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { isElevatedAdminRole, verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { getRidersForLedgerAction, type RidersForLedgerResult } from '@/actions/rider-ledger.actions';
import { UserRole } from '@/types';
import { RiderLedgerClient } from './RiderLedgerClient';

export default async function RiderLedgerPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  // Authoritatively verify live DB elevated administrator clearance (ADMIN / SUPER_ADMIN only).
  // DELIVERY MANAGER (even with legacy persisted delivery:settle), RIDER, CUSTOMER, GUEST are denied.
  const auth = await verifyElevatedAdminAuth();
  if (!auth.authorized || !auth.userId || !isElevatedAdminRole(auth.role)) {
    redirect('/admin?error=unauthorized');
  }

  const initialRes = await getRidersForLedgerAction({ filter: 'all' });
  const initialData: RidersForLedgerResult =
    initialRes.success && initialRes.data
      ? initialRes.data
      : {
          riders: [],
          totalOutstandingCod: 0,
          softDeletedOutstandingCod: 0,
          totalCount: 0,
          activeCount: 0,
          softDeletedCount: 0,
        };

  const initialLoadError = initialRes.success ? null : initialRes.error;
  const adminRoleLabel = auth.role === UserRole.SUPER_ADMIN ? 'Super Admin' : 'Admin';

  return (
    <RiderLedgerClient
      initialData={initialData}
      initialLoadError={initialLoadError}
      adminRoleLabel={adminRoleLabel}
    />
  );
}
