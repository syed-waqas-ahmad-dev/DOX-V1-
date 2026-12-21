import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { isElevatedAdminRole, verifyAdminConsoleAuth } from '@/lib/auth-guard';
import { User } from '@/models/User';
import { connectToDatabase } from '@/lib/db/connect';
import { UserRole } from '@/types';
import AdminDashboardClient from './AdminDashboardClient';

export default async function AdminDashboardPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  const auth = await verifyAdminConsoleAuth();
  if (!auth.authorized || !auth.userId || !auth.role) {
    redirect('/my-account');
  }

  if (isElevatedAdminRole(auth.role)) {
    return (
      <AdminDashboardClient
        userRole={auth.role}
        userDepartment={null}
        userPermissions={[]}
      />
    );
  }

  if (auth.role === UserRole.MANAGER && auth.department) {
    await connectToDatabase();
    const userDoc = await User.findById(auth.userId).select('permissions').lean();
    const permissions = Array.isArray(userDoc?.permissions) ? (userDoc.permissions as string[]) : [];

    return (
      <AdminDashboardClient
        userRole={UserRole.MANAGER}
        userDepartment={auth.department}
        userPermissions={permissions}
      />
    );
  }

  redirect('/my-account');
}
