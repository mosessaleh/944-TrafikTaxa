import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromRequest } from '@/lib/auth';
import { validateCSRFMiddleware } from '@/lib/csrf';
import { clientIpKey, limitOrThrow, limitCSRFValidationFailures } from '@/lib/rate-limit';
import { parseComplaintConversation } from '@/lib/complaint-helpers';

/**
 * POST /api/complaints/[id]/reply - Add reply to complaint conversation
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    // Rate limiting (نفس سياسة إنشاء الشكوى)
    await limitOrThrow('complaints-reply:' + clientIpKey(request), { points: 10, durationSec: 300 });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests, try again later.' },
      { status: error?.status || 429 }
    );
  }

  try {
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json(
        { ok: false, error: 'Authentication required' },
        { status: 401 }
      );
    }

    // CSRF (المسار يغيّر حالة الشكوى — كان بلا حماية سابقاً)
    const isValidCSRF = await validateCSRFMiddleware(request, user.id);
    if (!isValidCSRF) {
      const clientKey = clientIpKey(request);
      try {
        await limitCSRFValidationFailures(clientKey);
      } catch (rateLimitError: any) {
        return NextResponse.json(
          { ok: false, error: 'Too many failed requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': rateLimitError.retryAfter?.toString() || '900' } }
        );
      }
      return NextResponse.json({ ok: false, error: 'Invalid CSRF token' }, { status: 403 });
    }

    const complaintId = params.id;

    if (!complaintId || isNaN(Number(complaintId))) {
      return NextResponse.json(
        { ok: false, error: 'Invalid complaint ID' },
        { status: 400 }
      );
    }

    const complaint = await (prisma as any).complaint.findUnique({
      where: { id: Number(complaintId) },
    });

    if (!complaint) {
      return NextResponse.json(
        { ok: false, error: 'Complaint not found' },
        { status: 404 }
      );
    }

    // Check if user is admin or the complaint owner
    const isAdmin = user.type === 'user' && ['ADMIN', 'SUPER_ADMIN'].includes((user as any).role);
    const isOwner = complaint.userId === user.id;
    if (!isAdmin && !isOwner) {
      console.warn('complaints/reply: access denied', { complaintId: complaint.id, userId: user.id });
      return NextResponse.json(
        { ok: false, error: 'Access denied' },
        { status: 403 }
      );
    }

    if (complaint.status !== 'OPEN') {
      return NextResponse.json(
        { ok: false, error: 'Cannot reply to closed complaint' },
        { status: 400 }
      );
    }

    const { reply } = await request.json();

    if (!reply || typeof reply !== 'string' || reply.trim().length === 0) {
      return NextResponse.json(
        { ok: false, error: 'Reply is required' },
        { status: 400 }
      );
    }

    // قراءة المحادثة بصيغتيها (JSON الجديدة والنص القديم) — سابقاً كانت
    // JSON.parse المباشرة تكسر الرد على الشكاوى القديمة برسالة 500.
    const currentConversation = parseComplaintConversation(complaint.complaint);

    // Add reply based on user type
    if (isOwner) {
      // User replying - check if admin was the last to reply
      const lastMessage = currentConversation[currentConversation.length - 1];
      if (!lastMessage || !lastMessage.startsWith('Admin:')) {
        return NextResponse.json(
          { ok: false, error: 'Cannot reply until admin responds' },
          { status: 400 }
        );
      }
      // Add user reply
      const newConversation = [...currentConversation, `Me: ${reply.trim()}`];
      await (prisma as any).complaint.update({
        where: { id: Number(complaintId) },
        data: {
          complaint: JSON.stringify(newConversation),
          updatedAt: new Date(),
        },
      });
    } else if (isAdmin) {
      // Admin can always reply (no restrictions for admin)
      // Add admin reply
      const newConversation = [...currentConversation, `Admin: ${reply.trim()}`];
      await (prisma as any).complaint.update({
        where: { id: Number(complaintId) },
        data: {
          complaint: JSON.stringify(newConversation),
          updatedAt: new Date(),
        },
      });
    }

    return NextResponse.json({
      ok: true,
      message: 'Reply added successfully'
    });

  } catch (error: any) {
    console.error('complaints/reply: error', { message: error?.message });
    return NextResponse.json(
      { ok: false, error: 'Could not add reply' },
      { status: 500 }
    );
  }
}
