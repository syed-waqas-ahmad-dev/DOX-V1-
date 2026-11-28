'use client';

/**
 * @file app/admin/delivery-partners/page.tsx
 * @description Enterprise Delivery Partner & Private Fleet Command Center for OX Shoes Pakistan.
 * 100% Free Stack (MongoDB, Leaflet + OpenStreetMap, Haversine routing).
 * Features:
 *  - Partner Management CRUD (Create, Edit, Soft Delete, Deactivate)
 *  - Live Radar Map on OpenStreetMap with green status dots & COD tracking
 *  - Order Assignment & Dispatch Engine with Haversine distance
 *  - Office COD Reconciliation & Settlement ("Mark as Received in Office")
 *  - Rider Wallet Adjustment & Commission Credits
 *  - Delivery History, Proof Photo Viewer & Performance Metrics
 * Strict TypeScript: ZERO `any`.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Logo } from '@/components/layout/Logo';
import { DeliveryPartnersMap } from '@/components/maps/DeliveryPartnersMap';
import {
  getAllDeliveryPartners,
  updateDeliveryPartner,
  deleteDeliveryPartner,
  markCodReceivedInOffice,
  getAllDeliveryAssignments,
  assignOrderToPartner,
  reassignOrder,
  unassignOrder,
  getActiveRidersForCity,
  getDeliveryDashboardMetrics,
} from '@/actions/delivery.actions';
import { getAllOrders, getOrderById } from '@/actions/order.actions';
import { formatPKR } from '@/lib/formatters/currency';
import { formatDate } from '@/lib/formatters/date';
import { DELIVERY_PARTNER_CITIES } from '@/lib/constants';
import {
  DeliveryPartnerStatus,
  DeliveryAssignmentStatus,
  type IDeliveryPartner,
  type IDeliveryAssignment,
  type IOrder,
} from '@/types';
import {
  Bike,
  Users,
  MapPin,
  Phone,
  ShieldCheck,
  Plus,
  RefreshCw,
  Search,
  Filter,
  CheckCircle2,
  AlertCircle,
  Clock,
  ArrowLeft,
  DollarSign,
  Wallet,
  Navigation,
  Edit2,
  Trash2,
  ExternalLink,
  ChevronRight,
  TrendingUp,
  Package,
  X,
  CreditCard,
  UserCheck,
  UserX,
  SlidersHorizontal,
  Compass,
  ArrowRight,
  Sparkles,
  Loader2,
} from 'lucide-react';
import { RiderPhotoUploadField } from '@/components/admin/delivery-partners/RiderPhotoUploadField';
import { validateRiderPhotoFileMeta } from '@/lib/delivery-partner-photo-validation';

interface ParsedDeliveryPartnerResponse {
  ok: boolean;
  message?: string;
  error?: string;
}

const UPLOAD_REJECTED_FALLBACK_MESSAGE =
  'Image too large or upload rejected by server. Please use an image under 4 MB.';

function sanitizeServerText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // Never render raw HTML pages or stack traces in the UI
  if (/<(?:!doctype|html|head|body|title|pre|script)\b/i.test(trimmed)) {
    return undefined;
  }
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) return undefined;
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine;
}

async function parseDeliveryPartnerApiResponse(
  response: Response,
  options: { hadPhoto: boolean; fallbackError: string }
): Promise<ParsedDeliveryPartnerResponse> {
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    rawText = '';
  }

  let parsed: { success?: unknown; message?: unknown; error?: unknown } | null = null;
  if (rawText.trim().length > 0) {
    try {
      const candidate = JSON.parse(rawText) as unknown;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as { success?: unknown; message?: unknown; error?: unknown };
      }
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    const isSuccess = response.ok && parsed.success === true;
    const cleanMessage = sanitizeServerText(parsed.message);
    const cleanError = sanitizeServerText(parsed.error);

    if (isSuccess) {
      return { ok: true, message: cleanMessage };
    }

    const resolvedError =
      cleanError === 'photo_upload_unreadable'
        ? cleanMessage || 'Photo file could not be read. Please re-upload the image.'
        : cleanError ||
          cleanMessage ||
          (response.status === 413 ? UPLOAD_REJECTED_FALLBACK_MESSAGE : options.fallbackError);

    return { ok: false, error: resolvedError };
  }

  if (response.status === 413 || (!response.ok && options.hadPhoto)) {
    return { ok: false, error: UPLOAD_REJECTED_FALLBACK_MESSAGE };
  }

  if (!response.ok) {
    if (response.status === 502) {
      return { ok: false, error: 'Upload service temporarily unavailable. Please try again.' };
    }
    return { ok: false, error: options.fallbackError };
  }

  return {
    ok: false,
    error: 'Unexpected response from server. Please refresh and verify before trying again.',
  };
}

export default function AdminDeliveryPartnersPage() {
  const [activeTab, setActiveTab] = useState<'partners' | 'map' | 'assignments' | 'cod'>('partners');
  const [loading, setLoading] = useState(true);
  const [partners, setPartners] = useState<IDeliveryPartner[]>([]);
  const [assignments, setAssignments] = useState<IDeliveryAssignment[]>([]);
  const [pendingOrders, setPendingOrders] = useState<IOrder[]>([]);
  const [selectedCity, setSelectedCity] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [statusNotice, setStatusNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Metrics
  const [metrics, setMetrics] = useState({
    totalPartners: 0,
    activePartners: 0,
    totalAssignments: 0,
    deliveredCount: 0,
    outForDeliveryCount: 0,
    failedCount: 0,
    totalCodInTransit: 0,
  });

  // Modal States
  const [showAddPartnerModal, setShowAddPartnerModal] = useState(false);
  const [editingPartner, setEditingPartner] = useState<IDeliveryPartner | null>(null);
  const [assigningOrder, setAssigningOrder] = useState<IOrder | null>(null);
  const [candidateRiders, setCandidateRiders] = useState<Array<IDeliveryPartner & { distanceKm?: number }>>([]);
  const [reassigningAssignment, setReassigningAssignment] = useState<IDeliveryAssignment | null>(null);
  const [adjustingWalletPartner, setAdjustingWalletPartner] = useState<IDeliveryPartner | null>(null);
  const [walletAmount, setWalletAmount] = useState<number>(500);

  // Form State for New Partner
  const [newPartner, setNewPartner] = useState({
    name: '',
    phone: '',
    cnic: '',
    bikeNumber: '',
    password: '',
    area: '',
    city: 'Peshawar',
  });

  // Rider Photo Upload State (Register Modal)
  const [selectedRiderPhoto, setSelectedRiderPhoto] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [addModalError, setAddModalError] = useState<string | null>(null);
  const riderPhotoInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const createSubmittingRef = useRef(false);

  // Rider Photo Upload State (Edit Modal)
  const [editSelectedRiderPhoto, setEditSelectedRiderPhoto] = useState<File | null>(null);
  const [editPreviewUrl, setEditPreviewUrl] = useState<string | null>(null);
  const [editPhotoRemoved, setEditPhotoRemoved] = useState(false);
  const [isUpdatingPartner, setIsUpdatingPartner] = useState(false);
  const [editUploadError, setEditUploadError] = useState<string | null>(null);
  const [editModalError, setEditModalError] = useState<string | null>(null);
  const editRiderPhotoInputRef = useRef<HTMLInputElement | null>(null);
  const editPreviewUrlRef = useRef<string | null>(null);
  const updateSubmittingRef = useRef(false);

  const replaceAddPreviewUrl = useCallback((nextUrl: string | null) => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
    }
    previewUrlRef.current = nextUrl;
    setPreviewUrl(nextUrl);
  }, []);

  const replaceEditPreviewUrl = useCallback((nextUrl: string | null) => {
    if (editPreviewUrlRef.current) {
      URL.revokeObjectURL(editPreviewUrlRef.current);
    }
    editPreviewUrlRef.current = nextUrl;
    setEditPreviewUrl(nextUrl);
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      if (editPreviewUrlRef.current) {
        URL.revokeObjectURL(editPreviewUrlRef.current);
      }
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [pRes, aRes, mRes, oRes] = await Promise.all([
        getAllDeliveryPartners({ city: selectedCity !== 'all' ? selectedCity : undefined }),
        getAllDeliveryAssignments({ city: selectedCity !== 'all' ? selectedCity : undefined }),
        getDeliveryDashboardMetrics(),
        getAllOrders().catch(() => ({ success: false, data: [] })),
      ]);

      if (pRes.success && pRes.data) setPartners(pRes.data);
      if (aRes.success && aRes.data) setAssignments(aRes.data);
      if (mRes.success && mRes.data) setMetrics(mRes.data);

      if (oRes.success && oRes.data) {
        // Find unassigned orders
        const assignmentsList = aRes.success && aRes.data ? aRes.data : [];
        const assignedOrderIds = new Set(assignmentsList.map((a) => a.orderId.toString()));
        const unassigned = oRes.data.filter(
          (ord) => !assignedOrderIds.has(ord._id.toString()) && ord.status !== 'Delivered' && ord.status !== 'Cancelled'
        );
        setPendingOrders(unassigned);
      }
    } catch {
      // Ignore
    } finally {
      setLoading(false);
    }
  }, [selectedCity]);

  useEffect(() => {
    let active = true;
    Promise.all([
      getAllDeliveryPartners({ city: selectedCity !== 'all' ? selectedCity : undefined }),
      getAllDeliveryAssignments({ city: selectedCity !== 'all' ? selectedCity : undefined }),
      getDeliveryDashboardMetrics(),
      getAllOrders().catch(() => ({ success: false, data: [] })),
    ])
      .then(([pRes, aRes, mRes, oRes]) => {
        if (!active) return;
        if (pRes.success && pRes.data) setPartners(pRes.data);
        if (aRes.success && aRes.data) setAssignments(aRes.data);
        if (mRes.success && mRes.data) setMetrics(mRes.data);

        if (oRes.success && oRes.data) {
          const assignmentsList = aRes.success && aRes.data ? aRes.data : [];
          const assignedOrderIds = new Set(assignmentsList.map((a) => a.orderId.toString()));
          const unassigned = oRes.data.filter(
            (ord) => !assignedOrderIds.has(ord._id.toString()) && ord.status !== 'Delivered' && ord.status !== 'Cancelled'
          );
          setPendingOrders(unassigned);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [selectedCity]);

  // Auto-polling for Live Fleet Radar map tab when visible
  const isPollingRef = useRef<boolean>(false);

  useEffect(() => {
    if (activeTab !== 'map' || typeof window === 'undefined') return;

    const pollFleetLocations = async () => {
      if (document.visibilityState !== 'visible' || isPollingRef.current) return;
      isPollingRef.current = true;
      try {
        const pRes = await getAllDeliveryPartners({
          city: selectedCity !== 'all' ? selectedCity : undefined,
        });
        if (pRes.success && pRes.data) {
          setPartners(pRes.data);
        }
      } catch {
        // Silent catch during background poll
      } finally {
        isPollingRef.current = false;
      }
    };

    const intervalId = setInterval(pollFleetLocations, 15000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        pollFleetLocations();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [activeTab, selectedCity]);

  const showFeedback = (type: 'success' | 'error', text: string) => {
    setStatusNotice({ type, text });
    setTimeout(() => setStatusNotice(null), 4000);
  };

  const resetAddPartnerForm = useCallback(() => {
    setNewPartner({
      name: '',
      phone: '',
      cnic: '',
      bikeNumber: '',
      password: '',
      area: '',
      city: 'Peshawar',
    });
    setSelectedRiderPhoto(null);
    replaceAddPreviewUrl(null);
    setUploadError(null);
    setAddModalError(null);
    if (riderPhotoInputRef.current) {
      riderPhotoInputRef.current.value = '';
    }
  }, [replaceAddPreviewUrl]);

  const handleCloseAddModal = () => {
    if (isUploading) return;
    resetAddPartnerForm();
    setShowAddPartnerModal(false);
  };

  const handleSelectAddRiderPhoto = (file: File) => {
    const validation = validateRiderPhotoFileMeta({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!validation.valid) {
      const errMsg = validation.error || 'Invalid image file.';
      setSelectedRiderPhoto(null);
      replaceAddPreviewUrl(null);
      setUploadError(errMsg);
      setAddModalError(errMsg);
      if (riderPhotoInputRef.current) {
        riderPhotoInputRef.current.value = '';
      }
      return;
    }

    setSelectedRiderPhoto(file);
    setUploadError(null);
    setAddModalError(null);
    replaceAddPreviewUrl(URL.createObjectURL(file));
  };

  const handleRemoveAddRiderPhoto = () => {
    setSelectedRiderPhoto(null);
    setUploadError(null);
    replaceAddPreviewUrl(null);
    if (riderPhotoInputRef.current) {
      riderPhotoInputRef.current.value = '';
    }
  };

  const openEditPartnerModal = (partner: IDeliveryPartner) => {
    setEditSelectedRiderPhoto(null);
    replaceEditPreviewUrl(null);
    setEditPhotoRemoved(false);
    setEditUploadError(null);
    setEditModalError(null);
    if (editRiderPhotoInputRef.current) {
      editRiderPhotoInputRef.current.value = '';
    }
    setEditingPartner({ ...partner, password: '' });
  };

  const closeEditPartnerModal = () => {
    if (isUpdatingPartner) return;
    setEditSelectedRiderPhoto(null);
    replaceEditPreviewUrl(null);
    setEditPhotoRemoved(false);
    setEditUploadError(null);
    setEditModalError(null);
    if (editRiderPhotoInputRef.current) {
      editRiderPhotoInputRef.current.value = '';
    }
    setEditingPartner(null);
  };

  const handleSelectEditRiderPhoto = (file: File) => {
    const validation = validateRiderPhotoFileMeta({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!validation.valid) {
      const errMsg = validation.error || 'Invalid image file.';
      setEditSelectedRiderPhoto(null);
      replaceEditPreviewUrl(null);
      setEditUploadError(errMsg);
      setEditModalError(errMsg);
      if (editRiderPhotoInputRef.current) {
        editRiderPhotoInputRef.current.value = '';
      }
      return;
    }

    setEditSelectedRiderPhoto(file);
    setEditPhotoRemoved(false);
    setEditUploadError(null);
    setEditModalError(null);
    replaceEditPreviewUrl(URL.createObjectURL(file));
  };

  const handleRemoveEditRiderPhoto = () => {
    setEditSelectedRiderPhoto(null);
    replaceEditPreviewUrl(null);
    setEditUploadError(null);
    setEditPhotoRemoved(true);
    if (editRiderPhotoInputRef.current) {
      editRiderPhotoInputRef.current.value = '';
    }
  };

  // Create Partner (multipart/form-data with server-validated Cloudinary upload)
  const handleCreatePartner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createSubmittingRef.current || isUploading) {
      return;
    }

    if (
      !newPartner.name.trim() ||
      !newPartner.phone.trim() ||
      !newPartner.password.trim() ||
      !newPartner.cnic.trim() ||
      !newPartner.bikeNumber.trim() ||
      !newPartner.area.trim() ||
      !newPartner.city.trim()
    ) {
      const msg = 'Please complete all required delivery partner details.';
      setAddModalError(msg);
      showFeedback('error', msg);
      return;
    }

    if (uploadError) {
      setAddModalError(uploadError);
      return;
    }

    if (selectedRiderPhoto) {
      const photoValidation = validateRiderPhotoFileMeta({
        name: selectedRiderPhoto.name,
        type: selectedRiderPhoto.type,
        size: selectedRiderPhoto.size,
      });
      if (!photoValidation.valid) {
        const errMsg = photoValidation.error || 'Invalid rider photo selected.';
        setUploadError(errMsg);
        setAddModalError(errMsg);
        showFeedback('error', errMsg);
        return;
      }
    }

    createSubmittingRef.current = true;
    setIsUploading(true);
    setAddModalError(null);

    try {
      const formData = new FormData();
      formData.append('name', newPartner.name.trim());
      formData.append('phone', newPartner.phone.trim());
      formData.append('password', newPartner.password);
      formData.append('cnic', newPartner.cnic.trim());
      formData.append('bikeNumber', newPartner.bikeNumber.trim());
      formData.append('city', newPartner.city.trim());
      formData.append('area', newPartner.area.trim());
      if (selectedRiderPhoto) {
        formData.append('photo', selectedRiderPhoto);
      }

      const response = await fetch('/api/admin/delivery-partners', {
        method: 'POST',
        body: formData,
      });

      const result = await parseDeliveryPartnerApiResponse(response, {
        hadPhoto: Boolean(selectedRiderPhoto),
        fallbackError: 'Failed to register delivery partner.',
      });

      if (!result.ok) {
        const errMsg = result.error || 'Failed to register delivery partner.';
        setAddModalError(errMsg);
        showFeedback('error', errMsg);
        return;
      }

      showFeedback('success', result.message || 'Delivery Partner registered successfully!');
      resetAddPartnerForm();
      setShowAddPartnerModal(false);
      await loadData();
    } catch {
      const errMsg = 'Network error while saving delivery partner. Please try again.';
      setAddModalError(errMsg);
      showFeedback('error', errMsg);
    } finally {
      createSubmittingRef.current = false;
      setIsUploading(false);
    }
  };

  // Update Partner (preserves existing photo unless replaced or explicitly removed)
  const handleUpdatePartner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPartner || updateSubmittingRef.current || isUpdatingPartner) return;

    if (
      !editingPartner.name.trim() ||
      !editingPartner.phone.trim() ||
      !editingPartner.cnic.trim() ||
      !editingPartner.bikeNumber.trim() ||
      !editingPartner.area.trim() ||
      !editingPartner.city.trim()
    ) {
      const msg = 'Please complete all required partner fields.';
      setEditModalError(msg);
      showFeedback('error', msg);
      return;
    }

    if (editUploadError) {
      setEditModalError(editUploadError);
      return;
    }

    if (editSelectedRiderPhoto) {
      const photoValidation = validateRiderPhotoFileMeta({
        name: editSelectedRiderPhoto.name,
        type: editSelectedRiderPhoto.type,
        size: editSelectedRiderPhoto.size,
      });
      if (!photoValidation.valid) {
        const errMsg = photoValidation.error || 'Invalid rider photo selected.';
        setEditUploadError(errMsg);
        setEditModalError(errMsg);
        showFeedback('error', errMsg);
        return;
      }
    }

    updateSubmittingRef.current = true;
    setIsUpdatingPartner(true);
    setEditModalError(null);

    try {
      const formData = new FormData();
      formData.append('id', editingPartner._id.toString());
      formData.append('name', editingPartner.name.trim());
      formData.append('phone', editingPartner.phone.trim());
      formData.append('cnic', editingPartner.cnic.trim());
      formData.append('bikeNumber', editingPartner.bikeNumber.trim());
      formData.append('area', editingPartner.area.trim());
      formData.append('city', editingPartner.city.trim());
      formData.append('status', editingPartner.status);
      if (editingPartner.password && editingPartner.password.trim()) {
        formData.append('password', editingPartner.password.trim());
      }
      if (editSelectedRiderPhoto) {
        formData.append('photo', editSelectedRiderPhoto);
      } else if (editPhotoRemoved) {
        formData.append('removePhoto', 'true');
      }

      const response = await fetch('/api/admin/delivery-partners', {
        method: 'PATCH',
        body: formData,
      });

      const result = await parseDeliveryPartnerApiResponse(response, {
        hadPhoto: Boolean(editSelectedRiderPhoto),
        fallbackError: 'Failed to update partner.',
      });

      if (!result.ok) {
        const errMsg = result.error || 'Failed to update partner.';
        setEditModalError(errMsg);
        showFeedback('error', errMsg);
        return;
      }

      showFeedback('success', result.message || 'Partner updated successfully.');
      setEditSelectedRiderPhoto(null);
      replaceEditPreviewUrl(null);
      setEditPhotoRemoved(false);
      setEditUploadError(null);
      setEditModalError(null);
      if (editRiderPhotoInputRef.current) {
        editRiderPhotoInputRef.current.value = '';
      }
      setEditingPartner(null);
      await loadData();
    } catch {
      const errMsg = 'Network error while updating delivery partner. Please try again.';
      setEditModalError(errMsg);
      showFeedback('error', errMsg);
    } finally {
      updateSubmittingRef.current = false;
      setIsUpdatingPartner(false);
    }
  };

  // Delete Partner
  const handleDeletePartner = async (id: string, name: string) => {
    if (!confirm(`Are you sure you want to deactivate rider ${name}?`)) return;
    const res = await deleteDeliveryPartner(id);
    if (res.success) {
      showFeedback('success', `Rider ${name} deactivated.`);
      loadData();
    } else {
      showFeedback('error', res.error || 'Failed to deactivate.');
    }
  };

  // COD Cash Settlement
  const handleCollectCod = async (partnerId: string, partnerName: string) => {
    const res = await markCodReceivedInOffice(partnerId);
    if (res.success) {
      showFeedback('success', `COD received from ${partnerName}! Balance settled in office.`);
      loadData();
    } else {
      showFeedback('error', res.error || 'Failed to mark received.');
    }
  };

  // Open Assign Modal
  const handleOpenAssignModal = async (order: IOrder) => {
    setAssigningOrder(order);
    const orderCity = order.shippingAddress?.city || '';
    const orderCoords = order.shippingAddress?.coordinates || null;
    const ridersRes = await getActiveRidersForCity(orderCity, orderCoords);
    if (ridersRes.success && ridersRes.data) {
      setCandidateRiders(ridersRes.data);
    }
  };

  // Assign Order to Rider
  const handleConfirmAssignment = async (riderId: string) => {
    if (!assigningOrder) return;
    const res = await assignOrderToPartner({
      orderId: assigningOrder._id.toString(),
      partnerId: riderId,
      expectedVersion: assigningOrder.version ?? 0,
    });

    if (res.success) {
      showFeedback('success', res.message || 'Order assigned to rider.');
      setAssigningOrder(null);
      loadData();
    } else {
      showFeedback('error', res.error || 'Failed to assign order.');
    }
  };

  // Re-assign Order
  const handleConfirmReassign = async (newRiderId: string) => {
    if (!reassigningAssignment) return;
    // Fetch order to get current version for OCC
    const orderRes = await getOrderById(reassigningAssignment.orderId.toString());
    if (!orderRes.success || !orderRes.data) {
      showFeedback('error', 'Order not found');
      return;
    }
    const expectedVersion = orderRes.data.version ?? 0;
    const res = await reassignOrder(reassigningAssignment._id.toString(), newRiderId, expectedVersion);
    if (res.success) {
      showFeedback('success', res.message || 'Order reassigned.');
      setReassigningAssignment(null);
      loadData();
    } else {
      showFeedback('error', res.error || 'Failed to reassign.');
    }
  };

  // Unassign Order
  const handleUnassign = async (assignmentId: string) => {
    if (!confirm('Are you sure you want to unassign this order from the rider?')) return;
    try {
      const assignmentObj = assignments.find((a) => a._id.toString() === assignmentId);
      if (!assignmentObj) { showFeedback('error', 'Assignment not found'); return; }
      const orderRes = await getOrderById(assignmentObj.orderId.toString());
      if (!orderRes.success || !orderRes.data) { showFeedback('error', 'Order not found'); return; }
      const expectedVersion = orderRes.data.version ?? 0;
      const res = await unassignOrder(assignmentId, expectedVersion);
      if (res.success) {
        showFeedback('success', 'Order unassigned and returned to general dispatch.');
        loadData();
      } else {
        showFeedback('error', res.error || 'Failed to unassign.');
      }
    } catch {
      showFeedback('error', 'Error unassigning.');
    }
  };

  // Wallet adjustment
  const handleAdjustWallet = async () => {
    if (!adjustingWalletPartner) return;
    const res = await updateDeliveryPartner({
      id: adjustingWalletPartner._id.toString(),
      walletDelta: walletAmount,
    });
    if (res.success) {
      showFeedback('success', `Wallet updated by PKR ${walletAmount}.`);
      setAdjustingWalletPartner(null);
      loadData();
    } else {
      showFeedback('error', res.error || 'Failed to adjust wallet.');
    }
  };

  const filteredPartners = partners.filter((p) => {
    const matchesSearch =
      p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      p.phone.includes(searchTerm) ||
      p.bikeNumber?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      p.area?.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesCity = selectedCity === 'all' || p.city.toLowerCase() === selectedCity.toLowerCase();
    return matchesSearch && matchesCity;
  });

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 flex flex-col justify-between selection:bg-amber-500 selection:text-black">
      {/* Header */}
      <header className="border-b border-neutral-800 bg-neutral-900/90 backdrop-blur-md px-4 sm:px-6 py-3.5 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-2.5 sm:flex sm:items-center sm:justify-between sm:gap-0 sticky top-0 z-30">
        <div className="contents sm:flex sm:items-center sm:gap-3">
          <Logo
            theme="dark"
            size="sm"
            withLink={false}
            className="col-start-1 row-start-1 justify-self-start"
          />
          <span className="col-start-1 row-start-2 justify-self-start text-[9px] sm:text-[10px] font-black px-2 sm:px-2.5 py-0.5 rounded bg-emerald-500 text-black uppercase tracking-wider sm:tracking-widest font-mono whitespace-nowrap">
            Private Fleet Command
          </span>
          <span className="hidden md:inline text-xs text-neutral-400">
            {metrics.activePartners} Active Riders · {metrics.deliveredCount} Delivered Today · {formatPKR(metrics.totalCodInTransit)} COD in Hand
          </span>
        </div>

        <div className="contents sm:flex sm:items-center sm:gap-3 text-xs">
          <Link
            href="/delivery"
            target="_blank"
            rel="noopener noreferrer"
            className="col-start-2 row-start-2 justify-self-end text-[11px] sm:text-xs px-2.5 sm:px-3 py-1 sm:py-1.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 hover:bg-emerald-500/30 transition-colors flex items-center gap-1.5 font-bold whitespace-nowrap"
            title="Open Mobile Rider App in new tab"
          >
            <Bike className="h-3.5 w-3.5 shrink-0" />
            <span>Open Rider App →</span>
          </Link>
          <Link
            href="/admin"
            className="col-start-2 row-start-1 justify-self-end text-neutral-400 hover:text-white transition-colors flex items-center gap-1 whitespace-nowrap"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            <span>Main ERP</span>
          </Link>
        </div>
      </header>

      {/* Main Body */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full flex-1 space-y-8">
        {/* Top Hero Banner */}
        <div className="p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-neutral-900 via-neutral-900 to-emerald-950/40 border border-neutral-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 shadow-xl">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-mono font-bold uppercase tracking-widest px-2.5 py-0.5 rounded bg-amber-400/10 text-amber-400 border border-amber-400/20">
                100% Free Stack • No Supabase • No Google Maps API
              </span>
              <span className="text-xs text-neutral-400">Peshawar & Nationwide Fleet</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black text-white uppercase tracking-tight flex items-center gap-3">
              <Bike className="h-7 w-7 text-emerald-400" />
              <span>Delivery Partner Fleet & Dispatch</span>
            </h1>
            <p className="text-xs sm:text-sm text-neutral-400 max-w-2xl">
              Admin-controlled internal courier fleet. Create delivery riders, assign COD orders with Haversine distance calculations, monitor riders live on OpenStreetMap, and reconcile cash in hand.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 self-stretch sm:self-auto">
            <button
              onClick={() => {
                resetAddPartnerForm();
                setShowAddPartnerModal(true);
              }}
              className="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-black text-xs uppercase tracking-wider transition-all shadow-md flex items-center gap-2 group hover:scale-105"
            >
              <Plus className="h-4 w-4" />
              <span>Add New Partner</span>
            </button>
            <button
              onClick={loadData}
              disabled={loading}
              className="p-2.5 bg-neutral-800 hover:bg-neutral-700 rounded-xl text-neutral-300 transition-colors"
              title="Refresh Fleet Data"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-amber-400' : ''}`} />
            </button>
          </div>
        </div>

        {/* Status Notification Toast */}
        {statusNotice && (
          <div
            className={`p-4 rounded-2xl text-xs font-bold flex items-center gap-2.5 animate-in fade-in ${
              statusNotice.type === 'success'
                ? 'bg-emerald-950/80 border border-emerald-500/40 text-emerald-300'
                : 'bg-red-950/80 border border-red-500/40 text-red-300'
            }`}
          >
            {statusNotice.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
            )}
            <span>{statusNotice.text}</span>
          </div>
        )}

        {/* 4 Metric Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div className="p-5 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <div className="flex items-center justify-between text-neutral-400 text-xs">
              <span>Active Fleet</span>
              <Users className="h-4 w-4 text-emerald-400" />
            </div>
            <div className="text-2xl font-black text-white">{metrics.activePartners} Riders</div>
            <div className="text-[11px] text-neutral-500">{metrics.totalPartners} Total in Database</div>
          </div>

          <div className="p-5 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <div className="flex items-center justify-between text-neutral-400 text-xs">
              <span>COD in Transit</span>
              <Wallet className="h-4 w-4 text-amber-400" />
            </div>
            <div className="text-2xl font-black text-amber-400">{formatPKR(metrics.totalCodInTransit)}</div>
            <div className="text-[11px] text-neutral-500">Collected by riders today</div>
          </div>

          <div className="p-5 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <div className="flex items-center justify-between text-neutral-400 text-xs">
              <span>Dispatched Today</span>
              <Package className="h-4 w-4 text-sky-400" />
            </div>
            <div className="text-2xl font-black text-white">{metrics.totalAssignments} Orders</div>
            <div className="text-[11px] text-emerald-400 font-bold">{metrics.deliveredCount} Delivered Successfully</div>
          </div>

          <div className="p-5 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-1">
            <div className="flex items-center justify-between text-neutral-400 text-xs">
              <span>Pending Assignment</span>
              <Clock className="h-4 w-4 text-neutral-400" />
            </div>
            <div className="text-2xl font-black text-white">{pendingOrders.length} Orders</div>
            <div className="text-[11px] text-neutral-500">Ready for rider dispatch</div>
          </div>
        </div>

        {/* Navigation Tabs Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-800 pb-3">
          <div className="flex items-center gap-2 overflow-x-auto text-xs font-bold">
            <button
              onClick={() => setActiveTab('partners')}
              className={`px-4 py-2 rounded-xl transition-all flex items-center gap-1.5 ${
                activeTab === 'partners'
                  ? 'bg-neutral-800 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>Riders Roster ({partners.length})</span>
            </button>

            <button
              onClick={() => setActiveTab('map')}
              className={`px-4 py-2 rounded-xl transition-all flex items-center gap-1.5 ${
                activeTab === 'map'
                  ? 'bg-neutral-800 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <Compass className="h-3.5 w-3.5 text-emerald-400" />
              <span>Live Fleet Map</span>
            </button>

            <button
              onClick={() => setActiveTab('assignments')}
              className={`px-4 py-2 rounded-xl transition-all flex items-center gap-1.5 ${
                activeTab === 'assignments'
                  ? 'bg-neutral-800 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <Package className="h-3.5 w-3.5" />
              <span>Dispatch & Assignments ({assignments.length})</span>
            </button>

            <button
              onClick={() => setActiveTab('cod')}
              className={`px-4 py-2 rounded-xl transition-all flex items-center gap-1.5 ${
                activeTab === 'cod'
                  ? 'bg-neutral-800 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <DollarSign className="h-3.5 w-3.5 text-amber-400" />
              <span>COD Office Settlement</span>
            </button>
          </div>

          {/* City Filter */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-neutral-500 font-bold">City:</span>
            <select
              value={selectedCity}
              onChange={(e) => setSelectedCity(e.target.value)}
              className="bg-neutral-900 border border-neutral-800 text-neutral-200 text-xs px-3 py-1.5 rounded-xl focus:outline-none focus:border-amber-400"
            >
              <option value="all">All Cities (Pakistan)</option>
              {DELIVERY_PARTNER_CITIES.map((c) => (
                <option key={c} value={c}>
                  {c === 'Peshawar' ? 'Peshawar (Hub)' : c}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* TAB 1: PARTNERS ROSTER */}
        {activeTab === 'partners' && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4">
              <div className="relative flex-1 max-w-md">
                <Search className="absolute left-3.5 top-3 h-4 w-4 text-neutral-500" />
                <input
                  type="text"
                  placeholder="Search rider by name, phone, bike number, or area..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full bg-neutral-900 border border-neutral-800 rounded-xl pl-10 pr-4 py-2.5 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="text-xs text-neutral-400 font-medium">
                Showing {filteredPartners.length} of {partners.length} registered fleet partners
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {filteredPartners.map((partner) => (
                <div
                  key={partner._id.toString()}
                  className="p-6 rounded-3xl bg-neutral-900 border border-neutral-800 shadow-md space-y-4 flex flex-col justify-between hover:border-neutral-700 transition-all"
                >
                  <div className="space-y-4">
                    {/* Header info */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="relative h-12 w-12 rounded-2xl bg-neutral-800 overflow-hidden border border-neutral-700 shrink-0 flex items-center justify-center">
                          {partner.photo ? (
                            <Image
                              src={partner.photo}
                              alt={partner.name}
                              fill
                              referrerPolicy="no-referrer"
                              className="object-cover"
                              sizes="48px"
                            />
                          ) : (
                            <Bike className="h-5 w-5 text-amber-400" />
                          )}
                        </div>
                        <div>
                          <h3 className="font-bold text-sm text-white line-clamp-1">{partner.name}</h3>
                          <span className="text-xs text-neutral-400 font-mono">{partner.phone}</span>
                        </div>
                      </div>

                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                          partner.status === DeliveryPartnerStatus.ACTIVE
                            ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                            : 'bg-red-500/20 text-red-400 border border-red-500/30'
                        }`}
                      >
                        {partner.status}
                      </span>
                    </div>

                    {/* Rider Details Grid */}
                    <div className="p-3.5 rounded-2xl bg-neutral-950/60 border border-neutral-800/80 space-y-2 text-xs">
                      <div className="flex justify-between">
                        <span className="text-neutral-500">Operating City:</span>
                        <span className="font-bold text-amber-400">{partner.city}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-neutral-500">Assigned Area:</span>
                        <span className="text-neutral-300 line-clamp-1">{partner.area}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-neutral-500">Bike Plate:</span>
                        <span className="font-mono font-bold text-neutral-200">{partner.bikeNumber}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-neutral-500">CNIC:</span>
                        <span className="font-mono text-neutral-400">{partner.cnic}</span>
                      </div>
                      <div className="flex justify-between border-t border-neutral-800/80 pt-1.5">
                        <span className="text-neutral-500 font-bold">Total Deliveries:</span>
                        <span className="font-bold text-white">{partner.totalDeliveries}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-neutral-500 font-bold">Wallet Balance:</span>
                        <span className="font-bold text-emerald-400 font-mono">{formatPKR(partner.walletBalance || 0)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-neutral-500 font-bold">COD Cash in Hand:</span>
                        <span className="font-bold text-amber-400 font-mono">{formatPKR(partner.codCollectedBalance || 0)}</span>
                      </div>
                    </div>
                  </div>

                  {/* Actions Bar */}
                  <div className="pt-3 border-t border-neutral-800 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => openEditPartnerModal(partner)}
                        className="p-2 bg-neutral-800 hover:bg-neutral-700 rounded-xl text-neutral-300 transition-colors"
                        title="Edit Partner"
                      >
                        <Edit2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => setAdjustingWalletPartner(partner)}
                        className="px-2.5 py-1.5 bg-neutral-800 hover:bg-neutral-700 rounded-xl text-emerald-400 text-xs font-bold transition-colors"
                        title="Adjust Wallet"
                      >
                        Wallet ±
                      </button>
                      {partner.codCollectedBalance > 0 && (
                        <button
                          onClick={() => handleCollectCod(partner._id.toString(), partner.name)}
                          className="px-2.5 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 text-amber-400 rounded-xl text-xs font-bold transition-colors"
                          title="Mark COD Cash Received in Office"
                        >
                          Settle COD
                        </button>
                      )}
                    </div>

                    <button
                      onClick={() => handleDeletePartner(partner._id.toString(), partner.name)}
                      className="p-2 text-neutral-500 hover:text-red-400 transition-colors"
                      title="Deactivate Partner"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 2: LIVE MAP RADAR */}
        {activeTab === 'map' && (
          <div className="space-y-4">
            <div className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-400 animate-ping" />
                <span className="font-bold text-white uppercase tracking-wider">
                  Live OpenStreetMap Fleet Radar
                </span>
                <span className="text-neutral-500">• Centered on {selectedCity === 'all' ? 'Pakistan' : selectedCity}</span>
              </div>
              <span className="text-neutral-400 text-[11px]">
                Showing active riders with live green status dots & COD tracking
              </span>
            </div>

            <DeliveryPartnersMap
              partners={filteredPartners}
              selectedCity={selectedCity}
              onSelectPartner={(partner) => {
                openEditPartnerModal(partner);
              }}
            />
          </div>
        )}

        {/* TAB 3: DISPATCH & ASSIGNMENTS */}
        {activeTab === 'assignments' && (
          <div className="space-y-8">
            {/* Unassigned Pending Orders Section */}
            {pendingOrders.length > 0 && (
              <div className="p-6 rounded-3xl bg-neutral-900 border border-amber-500/30 shadow-lg space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse" />
                    <h3 className="text-sm font-black uppercase tracking-wider text-white">
                      Orders Awaiting Rider Assignment ({pendingOrders.length})
                    </h3>
                  </div>
                  <span className="text-xs text-neutral-400">Assign to local city riders with distance check</span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {pendingOrders.map((ord) => {
                    const addr = ord.shippingAddress as unknown as Record<string, string> | undefined;
                    return (
                      <div
                        key={ord._id.toString()}
                        className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 flex flex-col justify-between space-y-3"
                      >
                        <div>
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-mono font-bold text-amber-400">#{ord.orderNumber}</span>
                            <span className="font-bold text-white">{formatPKR(ord.totalAmount)}</span>
                          </div>
                          <h4 className="font-bold text-sm text-neutral-200 mt-1">{addr?.fullName || 'Customer'}</h4>
                          <p className="text-xs text-neutral-400 line-clamp-1">
                            {[addr?.street || addr?.address, addr?.villageAddress].filter(Boolean).join(', ') || 'Address'}
                          </p>
                          <span className="text-[11px] font-bold text-emerald-400 block mt-0.5">
                            {[addr?.city || 'Pakistan', addr?.postalCode].filter(Boolean).join(' • ')}
                          </span>
                        </div>

                        <button
                          onClick={() => handleOpenAssignModal(ord)}
                          className="w-full py-2 bg-amber-400 hover:bg-amber-300 text-black rounded-xl text-xs font-black uppercase tracking-wider transition-colors shadow-sm flex items-center justify-center gap-1.5"
                        >
                          <Bike className="h-3.5 w-3.5" />
                          <span>Assign to Rider</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Current Fleet Assignments Table */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-black uppercase tracking-wider text-white">
                  Active Dispatch Assignments ({assignments.length})
                </h3>
                <span className="text-xs text-neutral-500">Live order fulfillment status across Pakistan</span>
              </div>

              <div className="bg-neutral-900 rounded-3xl border border-neutral-800 overflow-hidden shadow-lg">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs text-neutral-300">
                    <thead className="bg-neutral-950 text-neutral-400 font-mono text-[11px] uppercase border-b border-neutral-800">
                      <tr>
                        <th className="p-4">Order Ref</th>
                        <th className="p-4">Customer & City</th>
                        <th className="p-4">Assigned Rider</th>
                        <th className="p-4">Status</th>
                        <th className="p-4">COD Amount</th>
                        <th className="p-4">Proof Photo</th>
                        <th className="p-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-800/80">
                      {assignments.map((assignment) => (
                        <tr key={assignment._id.toString()} className="hover:bg-neutral-800/40 transition-colors">
                          <td className="p-4 font-mono font-bold text-amber-400">
                            {assignment.orderNumber}
                          </td>
                          <td className="p-4">
                            <div className="font-bold text-white">{assignment.customerName}</div>
                            <div className="text-neutral-400 text-[11px] line-clamp-1">{assignment.deliveryAddress}</div>
                            <span className="text-[10px] text-emerald-400 font-bold">{assignment.city}</span>
                          </td>
                          <td className="p-4">
                            <div className="font-bold text-neutral-200">🛵 {assignment.partnerName}</div>
                            <div className="font-mono text-neutral-400 text-[11px]">{assignment.partnerPhone}</div>
                          </td>
                          <td className="p-4">
                            <span
                              className={`inline-block px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                                assignment.status === DeliveryAssignmentStatus.DELIVERED
                                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                  : assignment.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY
                                  ? 'bg-sky-500/20 text-sky-400 border border-sky-500/30 animate-pulse'
                                  : assignment.status === DeliveryAssignmentStatus.PICKED
                                  ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                                  : assignment.status === DeliveryAssignmentStatus.FAILED
                                  ? 'bg-red-500/20 text-red-400 border border-red-500/30'
                                  : 'bg-neutral-800 text-neutral-300 border border-neutral-700'
                              }`}
                            >
                              {assignment.status.replace(/_/g, ' ')}
                            </span>
                            {assignment.failureReason && (
                              <div className="text-[10px] text-red-400 mt-1 line-clamp-1">
                                Reason: {assignment.failureReason}
                              </div>
                            )}
                          </td>
                          <td className="p-4 font-mono font-bold text-white">
                            {formatPKR(assignment.codAmount)}
                            {assignment.codCollected ? (
                              <span className="block text-[10px] text-emerald-400 font-normal">✓ Collected</span>
                            ) : (
                              <span className="block text-[10px] text-neutral-500 font-normal">Pending Cash</span>
                            )}
                          </td>
                          <td className="p-4">
                            {assignment.proofPhotoUrl ? (
                              <a
                                href={assignment.proofPhotoUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-block relative h-10 w-10 rounded-lg overflow-hidden border border-neutral-700 hover:scale-110 transition-transform"
                                title="View Delivery Proof Photo"
                              >
                                <Image
                                  src={assignment.proofPhotoUrl}
                                  alt="Proof"
                                  fill
                                  referrerPolicy="no-referrer"
                                  className="object-cover"
                                  sizes="40px"
                                />
                              </a>
                            ) : (
                              <span className="text-[11px] text-neutral-600">—</span>
                            )}
                          </td>
                          <td className="p-4 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              {assignment.status !== DeliveryAssignmentStatus.DELIVERED && (
                                <button
                                  onClick={() => setReassigningAssignment(assignment)}
                                  className="px-2.5 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-xs font-bold transition-colors"
                                  title="Reassign to another rider"
                                >
                                  Reassign
                                </button>
                              )}
                              <button
                                onClick={() => handleUnassign(assignment._id.toString())}
                                className="p-1.5 text-neutral-500 hover:text-red-400 transition-colors"
                                title="Unassign"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: COD OFFICE SETTLEMENT */}
        {activeTab === 'cod' && (
          <div className="space-y-6">
            <div className="p-6 rounded-3xl bg-neutral-900 border border-neutral-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
              <div>
                <h3 className="text-lg font-black uppercase text-white">COD Cash Reconciliation & Handover</h3>
                <p className="text-xs text-neutral-400 mt-0.5">
                  When riders return to the office at end of shift, verify their physical cash and mark as received.
                </p>
              </div>
              <div className="text-right">
                <span className="text-xs text-neutral-500 uppercase font-bold block">Total Cash in Rider Pockets</span>
                <span className="text-2xl font-black text-amber-400 font-mono">{formatPKR(metrics.totalCodInTransit)}</span>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {partners
                .filter((p) => (p.codCollectedBalance || 0) > 0)
                .map((partner) => (
                  <div
                    key={partner._id.toString()}
                    className="p-6 rounded-3xl bg-neutral-900 border border-amber-500/30 space-y-4 shadow-md flex flex-col justify-between"
                  >
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sm text-white">🛵 {partner.name}</span>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400">
                          {partner.city}
                        </span>
                      </div>
                      <div className="text-xs text-neutral-400 font-mono">{partner.phone} · Bike: {partner.bikeNumber}</div>
                      <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 text-center space-y-1">
                        <span className="text-[11px] text-neutral-500 uppercase font-bold">Unsettled COD Cash</span>
                        <div className="text-2xl font-black text-amber-400 font-mono">
                          {formatPKR(partner.codCollectedBalance || 0)}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={() => handleCollectCod(partner._id.toString(), partner.name)}
                      className="w-full py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-black text-xs uppercase tracking-wider transition-colors shadow-md flex items-center justify-center gap-1.5"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      <span>Mark Cash Received in Office</span>
                    </button>
                  </div>
                ))}
            </div>
          </div>
        )}
      </main>

      {/* MODAL 1: ADD DELIVERY PARTNER */}
      {showAddPartnerModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 sm:p-8 space-y-5 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-4">
              <div className="flex items-center gap-2">
                <Bike className="h-5 w-5 text-amber-400" />
                <h3 className="text-lg font-black uppercase text-white tracking-tight">
                  Register Delivery Partner
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCloseAddModal}
                disabled={isUploading}
                className="p-1 rounded-full text-neutral-400 hover:text-white disabled:opacity-50"
                aria-label="Close register partner modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {addModalError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-red-950/70 border border-red-500/40 text-red-300 text-xs font-medium flex items-center gap-2"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                <span>{addModalError}</span>
              </div>
            )}

            <form onSubmit={handleCreatePartner} className="space-y-4 text-xs">
              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Partner Full Name *</label>
                <input
                  type="text"
                  required
                  disabled={isUploading}
                  placeholder="e.g. Ali Khan (Peshawar Fleet)"
                  value={newPartner.name}
                  onChange={(e) => setNewPartner({ ...newPartner, name: e.target.value })}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Phone Number *</label>
                  <input
                    type="text"
                    required
                    disabled={isUploading}
                    placeholder="03001234567"
                    value={newPartner.phone}
                    onChange={(e) => setNewPartner({ ...newPartner, phone: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Login Password *</label>
                  <input
                    type="password"
                    required
                    disabled={isUploading}
                    placeholder="••••••"
                    value={newPartner.password}
                    onChange={(e) => setNewPartner({ ...newPartner, password: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">CNIC Number *</label>
                  <input
                    type="text"
                    required
                    disabled={isUploading}
                    placeholder="17301-1234567-1"
                    value={newPartner.cnic}
                    onChange={(e) => setNewPartner({ ...newPartner, cnic: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Bike Registration No *</label>
                  <input
                    type="text"
                    required
                    disabled={isUploading}
                    placeholder="PSH-7842"
                    value={newPartner.bikeNumber}
                    onChange={(e) => setNewPartner({ ...newPartner, bikeNumber: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white uppercase font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">City *</label>
                  <select
                    value={newPartner.city}
                    disabled={isUploading}
                    onChange={(e) => setNewPartner({ ...newPartner, city: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  >
                    {DELIVERY_PARTNER_CITIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Assigned Area *</label>
                  <input
                    type="text"
                    required
                    disabled={isUploading}
                    placeholder="Hayatabad & University Road"
                    value={newPartner.area}
                    onChange={(e) => setNewPartner({ ...newPartner, area: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <RiderPhotoUploadField
                selectedFile={selectedRiderPhoto}
                previewUrl={previewUrl}
                error={uploadError}
                disabled={isUploading}
                inputRef={riderPhotoInputRef}
                onFileSelect={handleSelectAddRiderPhoto}
                onValidationError={setUploadError}
                onRemovePhoto={handleRemoveAddRiderPhoto}
              />

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={handleCloseAddModal}
                  disabled={isUploading}
                  className="px-5 py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-bold disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUploading}
                  className="px-6 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-black uppercase tracking-wider shadow-md inline-flex items-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isUploading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {isUploading
                      ? selectedRiderPhoto
                        ? 'Uploading & Saving...'
                        : 'Saving Partner...'
                      : 'Save Partner'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: ASSIGN ORDER TO RIDER (WITH HAVERSINE DISTANCE) */}
      {assigningOrder && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-xl w-full p-6 sm:p-8 space-y-5 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-4">
              <div>
                <span className="text-[10px] font-mono font-bold text-amber-400 uppercase tracking-widest block">
                  Haversine Dispatch Optimizer
                </span>
                <h3 className="text-lg font-black uppercase text-white">
                  Assign Order #{assigningOrder.orderNumber}
                </h3>
              </div>
              <button
                onClick={() => setAssigningOrder(null)}
                className="p-1 rounded-full text-neutral-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-1 text-xs">
              <div className="flex justify-between">
                <span className="text-neutral-500">Destination:</span>
                <span className="font-bold text-white">
                  {assigningOrder.shippingAddress?.city || 'Unspecified'}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-neutral-500 shrink-0">Address:</span>
                <span className="text-neutral-300 text-right line-clamp-2">
                  {[
                    assigningOrder.shippingAddress?.street || assigningOrder.shippingAddress?.address,
                    assigningOrder.shippingAddress?.villageAddress,
                    assigningOrder.shippingAddress?.postalCode,
                  ]
                    .filter(Boolean)
                    .join(', ') || 'Address'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">COD Total:</span>
                <span className="font-bold text-amber-400 font-mono">{formatPKR(assigningOrder.totalAmount)}</span>
              </div>
            </div>

            <div className="space-y-3">
              <span className="text-xs font-bold text-neutral-400 uppercase tracking-wider block">
                Select Active Fleet Rider:
              </span>

              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                {candidateRiders.length === 0 ? (
                  <div className="p-6 text-center text-xs text-neutral-500 bg-neutral-950 rounded-2xl">
                    No active riders currently registered for this city. Please add a rider first.
                  </div>
                ) : (
                  candidateRiders.map((rider) => (
                    <div
                      key={rider._id.toString()}
                      className="p-3.5 rounded-2xl bg-neutral-950 border border-neutral-800 flex items-center justify-between hover:border-amber-400/50 transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-xl bg-neutral-800 text-amber-400 flex items-center justify-center font-bold text-sm">
                          🛵
                        </div>
                        <div className="text-xs">
                          <div className="font-bold text-white">{rider.name}</div>
                          <div className="text-neutral-500 text-[11px] font-mono">
                            {rider.bikeNumber} · {rider.area}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        {typeof rider.distanceKm === 'number' && (
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                            ~{rider.distanceKm} km
                          </span>
                        )}
                        <button
                          onClick={() => handleConfirmAssignment(rider._id.toString())}
                          className="px-3.5 py-1.5 bg-amber-400 hover:bg-amber-300 text-black font-black text-xs rounded-xl uppercase tracking-wider transition-colors"
                        >
                          Dispatch
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: REASSIGN ORDER */}
      {reassigningAssignment && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-lg w-full p-6 sm:p-8 space-y-5 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-4">
              <div>
                <span className="text-[10px] font-mono font-bold text-amber-400 uppercase tracking-widest block">
                  Re-assign Order
                </span>
                <h3 className="text-lg font-black uppercase text-white">
                  Order #{reassigningAssignment.orderNumber}
                </h3>
              </div>
              <button
                onClick={() => setReassigningAssignment(null)}
                className="p-1 rounded-full text-neutral-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="text-xs text-neutral-400">
              Current rider: <strong className="text-white">{reassigningAssignment.partnerName}</strong>. Choose a replacement rider to take over this consignment:
            </p>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              {partners
                .filter((p) => p._id.toString() !== reassigningAssignment.partnerId.toString())
                .map((rider) => (
                  <div
                    key={rider._id.toString()}
                    className="p-3.5 rounded-2xl bg-neutral-950 border border-neutral-800 flex items-center justify-between hover:border-neutral-700"
                  >
                    <div className="text-xs">
                      <div className="font-bold text-white">🛵 {rider.name}</div>
                      <div className="text-neutral-500 font-mono text-[11px]">{rider.city} · {rider.bikeNumber}</div>
                    </div>
                    <button
                      onClick={() => handleConfirmReassign(rider._id.toString())}
                      className="px-3.5 py-1.5 bg-neutral-800 hover:bg-amber-400 hover:text-black text-neutral-200 text-xs font-bold rounded-xl transition-colors"
                    >
                      Assign Here
                    </button>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: ADJUST WALLET */}
      {adjustingWalletPartner && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-sm w-full p-6 space-y-4 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <h3 className="text-sm font-black uppercase text-white">
                Adjust Wallet: {adjustingWalletPartner.name}
              </h3>
              <button onClick={() => setAdjustingWalletPartner(null)} className="text-neutral-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 text-xs">
              <div className="flex justify-between text-neutral-400">
                <span>Current Balance:</span>
                <span className="font-mono font-bold text-emerald-400">
                  {formatPKR(adjustingWalletPartner.walletBalance || 0)}
                </span>
              </div>

              <div className="space-y-1 pt-2">
                <label className="font-bold text-neutral-300">Adjustment Amount (PKR)</label>
                <input
                  type="number"
                  value={walletAmount}
                  onChange={(e) => setWalletAmount(Number(e.target.value))}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2 text-white font-mono focus:outline-none focus:border-amber-400"
                />
                <span className="text-[10px] text-neutral-500">Positive adds funds, negative deducts.</span>
              </div>
            </div>

            <button
              onClick={handleAdjustWallet}
              className="w-full py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-black text-xs uppercase tracking-wider transition-colors"
            >
              Update Wallet
            </button>
          </div>
        </div>
      )}

      {/* MODAL 5: EDIT DELIVERY PARTNER */}
      {editingPartner && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 sm:p-8 space-y-5 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-4">
              <div className="flex items-center gap-2">
                <Edit2 className="h-5 w-5 text-amber-400" />
                <h3 className="text-lg font-black uppercase text-white tracking-tight">
                  Edit Delivery Partner
                </h3>
              </div>
              <button
                type="button"
                onClick={closeEditPartnerModal}
                disabled={isUpdatingPartner}
                className="p-1 rounded-full text-neutral-400 hover:text-white disabled:opacity-50"
                aria-label="Close edit partner modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {editModalError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-red-950/70 border border-red-500/40 text-red-300 text-xs font-medium flex items-center gap-2"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                <span>{editModalError}</span>
              </div>
            )}

            <form onSubmit={handleUpdatePartner} className="space-y-4 text-xs">
              <div className="space-y-1">
                <label className="font-bold text-neutral-300">Partner Full Name *</label>
                <input
                  type="text"
                  required
                  disabled={isUpdatingPartner}
                  value={editingPartner.name}
                  onChange={(e) => setEditingPartner({ ...editingPartner, name: e.target.value })}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Phone Number *</label>
                  <input
                    type="text"
                    required
                    disabled={isUpdatingPartner}
                    value={editingPartner.phone}
                    onChange={(e) => setEditingPartner({ ...editingPartner, phone: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">New Password (Optional)</label>
                  <input
                    type="password"
                    disabled={isUpdatingPartner}
                    placeholder="Leave blank to keep current"
                    value={editingPartner.password || ''}
                    onChange={(e) => setEditingPartner({ ...editingPartner, password: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">CNIC Number *</label>
                  <input
                    type="text"
                    required
                    disabled={isUpdatingPartner}
                    value={editingPartner.cnic}
                    onChange={(e) => setEditingPartner({ ...editingPartner, cnic: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Bike Registration No *</label>
                  <input
                    type="text"
                    required
                    disabled={isUpdatingPartner}
                    value={editingPartner.bikeNumber}
                    onChange={(e) => setEditingPartner({ ...editingPartner, bikeNumber: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white uppercase font-mono focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">City *</label>
                  <select
                    value={editingPartner.city}
                    disabled={isUpdatingPartner}
                    onChange={(e) => setEditingPartner({ ...editingPartner, city: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  >
                    {editingPartner.city && !DELIVERY_PARTNER_CITIES.includes(editingPartner.city) && (
                      <option value={editingPartner.city}>{editingPartner.city}</option>
                    )}
                    {DELIVERY_PARTNER_CITIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Status</label>
                  <select
                    value={editingPartner.status}
                    disabled={isUpdatingPartner}
                    onChange={(e) =>
                      setEditingPartner({
                        ...editingPartner,
                        status: e.target.value as DeliveryPartnerStatus,
                      })
                    }
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  >
                    <option value={DeliveryPartnerStatus.ACTIVE}>Active</option>
                    <option value={DeliveryPartnerStatus.INACTIVE}>Inactive</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="font-bold text-neutral-300">Assigned Area *</label>
                  <input
                    type="text"
                    required
                    disabled={isUpdatingPartner}
                    value={editingPartner.area}
                    onChange={(e) => setEditingPartner({ ...editingPartner, area: e.target.value })}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
                  />
                </div>
              </div>

              <RiderPhotoUploadField
                selectedFile={editSelectedRiderPhoto}
                previewUrl={editPreviewUrl}
                existingPhotoUrl={editingPartner.photo}
                photoRemoved={editPhotoRemoved}
                error={editUploadError}
                disabled={isUpdatingPartner}
                inputRef={editRiderPhotoInputRef}
                onFileSelect={handleSelectEditRiderPhoto}
                onValidationError={setEditUploadError}
                onRemovePhoto={handleRemoveEditRiderPhoto}
              />

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={closeEditPartnerModal}
                  disabled={isUpdatingPartner}
                  className="px-5 py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-bold disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUpdatingPartner}
                  className="px-6 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-black uppercase tracking-wider shadow-md inline-flex items-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isUpdatingPartner && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {isUpdatingPartner
                      ? editSelectedRiderPhoto
                        ? 'Uploading & Updating...'
                        : 'Updating Partner...'
                      : 'Update Partner'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
