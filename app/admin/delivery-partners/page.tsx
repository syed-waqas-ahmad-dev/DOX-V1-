import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { verifyDepartmentAuth } from '@/lib/auth-guard';
import { Department } from '@/types';
import DeliveryPartnersClient from './DeliveryPartnersClient';

export default async function DeliveryPartnersPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.revoked) {
    redirect('/login');
  }

  const auth = await verifyDepartmentAuth({
    requiredDepartment: Department.DELIVERY,
    requiredPermission: 'delivery:partners',
  });

  if (auth.authorized) {
    return <DeliveryPartnersClient />;
  }

  redirect('/admin?error=unauthorized');
}
